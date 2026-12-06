import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { CtxProjectDetail, CtxProjectSummary } from "../api/types.ts";
import { ConflictBox, EvidenceList, HealthPill, ItemList, projectHref } from "../components/context.tsx";
import { Icon } from "../components/icons.tsx";
import { Card, Collapsible, Empty, PageHeader, Pill, QueryView, RelTime, SkeletonCards, SkeletonList, Stat, Tabs } from "../components/ui.tsx";
import { avatarInitial, avatarTone } from "../lib/avatar.ts";
import { useCommand } from "../lib/command.ts";
import type { Tone } from "../lib/format.ts";
import { useQuery } from "../lib/query.ts";

function MuteButton({ p }: { p: Pick<CtxProjectSummary, "id" | "muted" | "status"> }) {
  const cmd = useCommand();
  const muted = p.muted || p.status !== "active";
  return (
    <button className="btn btn-sm btn-ghost" disabled={cmd.isPending(`mute:${p.id}`)} onClick={() => void cmd.run("context.project_mute", { id: p.id, muted: !muted }, { key: `mute:${p.id}` })}>
      <Icon name={muted ? "volume-2" : "volume-x"} size={13} />
      {muted ? "恢复" : "静音"}
    </button>
  );
}

export function ProjectsPage() {
  const [legacy, setLegacy] = useState(false);
  const q = useQuery<CtxProjectSummary[]>(`/api/context/projects${legacy ? "?legacy=1" : ""}`, { tags: ["context"] });
  return (
    <div className="page">
      <PageHeader
        title="项目"
        subtitle="从 Meego、消息和会议里识别出的长期工作单元。静音的项目不会出现在「今天」。"
        actions={
          <label className="check">
            <input type="checkbox" checked={legacy} onChange={(e) => setLegacy(e.target.checked)} />
            <span>显示已静音 / 历史遗留</span>
          </label>
        }
      />
      <QueryView q={q} what="项目" loading={<SkeletonCards />}>
        {(list) => {
          if (!list.length)
            return (
              <Empty title="还没有识别出项目" icon="◇">
                采集并理解消息后，这里会列出你参与的项目。
              </Empty>
            );
          // 两层：保留后端最近活跃排序，按顶层项目顺序渲染分组容器或独立卡片
          const ids = new Set(list.map((p) => p.id));
          const kidsByParent = new Map<string, CtxProjectSummary[]>();
          const tops: CtxProjectSummary[] = [];
          for (const p of list) {
            if (p.parent_id && ids.has(p.parent_id)) {
              const bucket = kidsByParent.get(p.parent_id);
              if (bucket) bucket.push(p);
              else kidsByParent.set(p.parent_id, [p]);
            } else {
              tops.push(p);
            }
          }
          return (
            <div className="proj-grid">
              {tops.map((t) => {
                const kids = kidsByParent.get(t.id);
                if (kids?.length) {
                  return (
                    <div key={t.id} className="proj-group-box">
                      <ProjectCard p={t} />
                      <div className="proj-grid proj-children">
                        {kids.map((c) => (
                          <ProjectCard key={c.id} p={c} />
                        ))}
                      </div>
                    </div>
                  );
                }
                return <ProjectCard key={t.id} p={t} />;
              })}
            </div>
          );
        }}
      </QueryView>
    </div>
  );
}

function ProjectCard({ p }: { p: CtxProjectSummary }) {
  const healthClass = !p.muted && p.status === "active" ? (p.health === "blocked" ? "proj-card-blocked" : p.health === "risk" ? "proj-card-risk" : "") : "";
  return (
    <section className={`card proj-card ${healthClass} ${p.muted || p.status !== "active" ? "proj-dim" : ""} ${p.parent_id ? "proj-sub" : ""}`}>
      <div className="card-body">
        <div className="row-between">
          <Link to={projectHref(p.id)} className="proj-name">
            {p.name}
          </Link>
          <HealthPill p={p} />
        </div>
        {(p.stage || p.my_role) && (
          <div className="small muted row-gap">
            {p.stage && <span>{p.stage}</span>}
            {p.stage && p.my_role && <span className="meta-sep" aria-hidden="true">·</span>}
            {p.my_role && <span>我：{p.my_role}</span>}
          </div>
        )}
        {p.description && <div className="muted small clamp2">{p.description}</div>}
        <div className="proj-foot row-gap small muted">
          <span>{p.open_items} 件未完成</span>
          {p.children > 0 && <span>{p.children} 个子项目</span>}
          {p.high_items > 0 && <Pill tone="warn">{p.high_items} 件紧急 / 风险</Pill>}
          <RelTime ts={p.last_activity} prefix="活跃于 " />
          <span className="spacer" />
          <MuteButton p={p} />
        </div>
      </div>
    </section>
  );
}

function SplitButton({ id, hasChildren }: { id: string; hasChildren: boolean }) {
  const cmd = useCommand();
  return (
    <button
      className="btn btn-sm"
      title="让模型按工作线把这个项目下的事项、知识、动态归类成子项目；可以重复执行"
      disabled={cmd.isPending(`split:${id}`)}
      onClick={() => void cmd.run("context.project_split", { id }, { key: `split:${id}` })}
    >
      <Icon name="git-branch" size={13} />
      {hasChildren ? "重新整理子项目" : "拆分子项目"}
    </button>
  );
}

type Tab = "items" | "done" | "knowledge" | "updates" | "people" | "conflicts";

export function ProjectDetailPage() {
  const { id = "" } = useParams();
  const q = useQuery<CtxProjectDetail>(`/api/context/projects/${encodeURIComponent(id)}`, { tags: ["context"] });
  const [tab, setTab] = useState<Tab>("items");
  return (
    <div className="page page-detail">
      <QueryView q={q} what="项目" loading={<SkeletonList rows={4} />}>
        {(p) => {
          const open = p.items.filter((i) => i.status === "open" || i.status === "snoozed");
          const closed = p.items.filter((i) => i.status === "done" || i.status === "dismissed");
          const openConflicts = p.conflicts.filter((c) => c.status === "open").length;
          const tabs: { key: Tab; label: string; count: number }[] = [
            { key: "items", label: "进行中", count: open.length },
            { key: "done", label: "已完成", count: closed.length },
            { key: "knowledge", label: "知识", count: p.knowledge.length },
            { key: "updates", label: "动态", count: p.updates.length },
            { key: "people", label: "人", count: p.people.length },
            { key: "conflicts", label: "冲突", count: openConflicts },
          ];
          return (
            <>
              <div className="crumbs small">
                <Link to="/projects">项目</Link>
                <Icon name="chevron-right" size={12} />
                {p.parent_id && (
                  <>
                    <Link to={projectHref(p.parent_id)}>{p.parent_name}</Link>
                    <Icon name="chevron-right" size={12} />
                  </>
                )}
                <span>{p.name}</span>
              </div>
              <div className="eyebrow">
                <HealthPill p={p} />
                {p.stage && <Pill tone="neutral">{p.stage}</Pill>}
                {p.my_role && <span className="muted small">我：{p.my_role}</span>}
              </div>
              <PageHeader
                title={p.name}
                subtitle={p.description || undefined}
                actions={
                  <div className="row-gap">
                    {!p.parent_id && <SplitButton id={p.id} hasChildren={p.subprojects.length > 0} />}
                    <MuteButton p={p} />
                  </div>
                }
              />
              <div className="stats">
                <Stat label="进行中事项" value={open.length} />
                <Stat label="紧急与风险" value={p.high_items} tone={p.high_items > 0 ? "warn" : undefined} />
                <Stat label="沉淀知识" value={p.knowledge.length} />
                <Stat label="相关成员" value={p.people.length} />
              </div>
              {p.subprojects.length > 0 && (
                <div className="proj-grid">
                  {p.subprojects.map((c) => (
                    <ProjectCard key={c.id} p={c} />
                  ))}
                </div>
              )}
              {p.refs.length > 0 && (
                <div className="row-gap small muted">
                  关联：
                  {p.refs.slice(0, 10).map((r) => (
                    <code key={r}>{r}</code>
                  ))}
                </div>
              )}
              <Card flush headStack actions={<Tabs label="项目内容" value={tab} onChange={setTab} items={tabs} />}>
                {tab === "items" && <ItemList items={open} showProject={p.subprojects.length > 0} empty={<Empty title="没有进行中的事项" icon="✓" />} />}
                {tab === "done" && <ItemList items={closed} showProject={p.subprojects.length > 0} empty={<Empty title="还没有完成的事项" />} />}
                {tab === "knowledge" &&
                  (p.knowledge.length ? (
                    <ul className="know-list">
                      {p.knowledge.map((k) => (
                        <li key={k.id}>
                          <div className="row-gap">
                            <Pill tone={KNOW_TONE[k.kind] ?? "info"} dot>
                              {KNOW_KIND[k.kind] ?? k.kind}
                            </Pill>
                            <strong>{k.title}</strong>
                          </div>
                          <div className="wrap">{k.content}</div>
                          <Collapsible summary={`依据 ${k.evidence.length}`}>
                            <EvidenceList ev={k.evidence} />
                          </Collapsible>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <Empty title="还没有沉淀知识" icon="❖" />
                  ))}
                {tab === "updates" &&
                  (p.updates.length ? (
                    <div className="card-pad">
                      <ol className="timeline-feed">
                        {p.updates.map((u) => (
                          <li key={u.id} className="timeline-node">
                            <div className="timeline-node-meta small muted">
                              <RelTime ts={u.time} />
                            </div>
                            <div className="timeline-node-body">{u.summary}</div>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ) : (
                    <Empty title="没有动态" icon="~" />
                  ))}
                {tab === "people" &&
                  (p.people.length ? (
                    <div className="people-cards">
                      {p.people.map((x) => (
                        <div key={x.id} className="person-chip-card">
                          <span className={`avatar av-${avatarTone(x.name)}`} aria-hidden="true">
                            {avatarInitial(x.name)}
                          </span>
                          <div>
                            <div>
                              <strong>{x.name}</strong>
                            </div>
                            {x.relation && <div className="muted small">{x.relation}</div>}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Empty title="还没有识别出相关的人" icon="☺" />
                  ))}
                {tab === "conflicts" &&
                  (p.conflicts.length ? (
                    <div className="card-pad">
                      {p.conflicts.map((c) => (
                        <ConflictBox key={c.id} c={c} />
                      ))}
                    </div>
                  ) : (
                    <Empty title="没有冲突" icon="✓" />
                  ))}
              </Card>
            </>
          );
        }}
      </QueryView>
    </div>
  );
}

export const KNOW_KIND: Record<string, string> = { decision: "决策", conclusion: "结论", doc: "文档", howto: "做法", fact: "事实" };
export const KNOW_TONE: Record<string, Tone> = { decision: "success", conclusion: "info", howto: "warn", doc: "neutral", fact: "muted" };
