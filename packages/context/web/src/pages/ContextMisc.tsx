import { useState } from "react";
import { Link } from "react-router-dom";
import type { CtxConvFocusView, CtxConvOverride, CtxConvTier, CtxDraftView, CtxKnowledgeView, CtxPersonView, CtxUpdateView } from "../api/types.ts";
import { DraftList, EvidenceList, projectHref } from "../components/context.tsx";
import { Icon } from "../components/icons.tsx";
import { Card, Collapsible, Empty, PageHeader, Pill, QueryView, RelTime, SearchInput, SkeletonCards, SkeletonList, Tabs } from "../components/ui.tsx";
import { avatarInitial, avatarTone } from "../lib/avatar.ts";
import { useCommand } from "../lib/command.ts";
import { useQuery } from "../lib/query.ts";
import { KNOW_KIND, KNOW_TONE } from "./Projects.tsx";

type KnowFilter = "all" | CtxKnowledgeView["kind"];
const KNOW_FILTERS: { key: KnowFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "decision", label: "决策" },
  { key: "conclusion", label: "结论" },
  { key: "howto", label: "做法" },
  { key: "doc", label: "文档" },
  { key: "fact", label: "事实" },
];

export function KnowledgePage() {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [kindFilter, setKindFilter] = useState<KnowFilter>("all");
  const list = useQuery<CtxKnowledgeView[]>(`/api/context/knowledge${term ? `?q=${encodeURIComponent(term)}` : ""}`, { tags: ["context"] });
  const cmd = useCommand();
  const kindCounts = (list.data ?? []).reduce<Record<KnowFilter, number>>(
    (acc, k) => {
      acc.all++;
      if (k.kind in acc) acc[k.kind]++;
      return acc;
    },
    { all: 0, decision: 0, conclusion: 0, howto: 0, doc: 0, fact: 0 },
  );
  return (
    <div className="page">
      <PageHeader title="知识" subtitle="从讨论和会议里沉淀的决策、结论、做法和关键文档。每条都能回到原文。" />
      <div className="toolbar">
        <Tabs
          label="知识类型"
          value={kindFilter}
          onChange={setKindFilter}
          items={KNOW_FILTERS.map((f) => ({ key: f.key, label: f.label, count: kindCounts[f.key] }))}
        />
        <SearchInput
          value={q}
          onChange={(v) => {
            setQ(v);
            if (!v && term) setTerm("");
          }}
          onSubmit={() => setTerm(q.trim())}
          onClear={() => setTerm("")}
          placeholder="搜索知识"
          ariaLabel="搜索知识"
        />
      </div>
      <QueryView q={list} what="知识" loading={<SkeletonCards />}>
        {(ks) => {
          const rows = kindFilter === "all" ? ks : ks.filter((k) => k.kind === kindFilter);
          if (!rows.length) {
            return <Empty title={term || kindFilter !== "all" ? "没有匹配的知识" : "还没有沉淀知识"} icon="❖" />;
          }
          return (
            <div className="know-grid">
              {rows.map((k) => (
                <Card key={k.id}>
                  <div className="row-gap">
                    <Pill tone={KNOW_TONE[k.kind] ?? "info"} dot>
                      {KNOW_KIND[k.kind] ?? k.kind}
                    </Pill>
                  </div>
                  <div className="know-card-title">{k.title}</div>
                  <div className="wrap know-card-body">{k.content}</div>
                  <div className="know-card-foot row-gap small muted">
                    {k.project_name && <Link to={projectHref(k.project_id)}>{k.project_name}</Link>}
                    <RelTime ts={k.updated} prefix="更新于 " />
                    <span className="spacer" />
                    <button
                      className="btn btn-sm btn-ghost btn-wrong"
                      disabled={cmd.isPending(`k:${k.id}`)}
                      onClick={() => void cmd.run("context.feedback", { entity: "knowledge", id: k.id, verdict: "wrong" }, { key: `k:${k.id}` })}
                    >
                      不对，删除
                    </button>
                  </div>
                  {k.evidence.length > 0 && (
                    <Collapsible summary={`依据 ${k.evidence.length}`}>
                      <EvidenceList ev={k.evidence} />
                    </Collapsible>
                  )}
                </Card>
              ))}
            </div>
          );
        }}
      </QueryView>
    </div>
  );
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function UpdatesPage() {
  const [days, setDays] = useState<"1" | "7" | "30">("7");
  const list = useQuery<CtxUpdateView[]>(`/api/context/updates?days=${days}`, { tags: ["context"] });
  return (
    <div className="page">
      <PageHeader
        title="动态"
        subtitle="项目层面的重要变化：上线、延期、方案变更、事故、状态流转。"
        actions={<Tabs label="时间范围" value={days} onChange={setDays} items={[{ key: "1", label: "24 小时" }, { key: "7", label: "7 天" }, { key: "30", label: "30 天" }]} />}
      />
      <QueryView q={list} what="动态" loading={<SkeletonList />}>
        {(us) => {
          if (!us.length) return <Empty title="这段时间没有动态" icon="~" />;
          const groups = new Map<string, CtxUpdateView[]>();
          for (const u of us) {
            const k = dayKey(u.time);
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k)!.push(u);
          }
          return (
            <>
              {[...groups.entries()].map(([day, items]) => (
                <section key={day} className="timeline-day">
                  <div className="timeline-day-head">
                    <h2 className="timeline-day-title">{day}</h2>
                    <span className="count">{items.length}</span>
                  </div>
                  <ol className="timeline-feed">
                    {items.map((u) => (
                      <li key={u.id} className="timeline-node">
                        <div className="timeline-node-meta small muted">
                          <RelTime ts={u.time} />
                          {u.project_name && <Link to={projectHref(u.project_id)}>{u.project_name}</Link>}
                        </div>
                        <div className="timeline-node-body">{u.summary}</div>
                        {u.evidence.length > 0 && (
                          <Collapsible summary="原文">
                            <EvidenceList ev={u.evidence} />
                          </Collapsible>
                        )}
                      </li>
                    ))}
                  </ol>
                </section>
              ))}
            </>
          );
        }}
      </QueryView>
    </div>
  );
}

export function PeoplePage() {
  const [q, setQ] = useState("");
  const list = useQuery<CtxPersonView[]>("/api/context/people", { tags: ["context"] });
  const term = q.trim().toLowerCase();
  return (
    <div className="page">
      <PageHeader
        title="人"
        subtitle="和你一起工作的人：关系、共同的项目、还有几件事和他有关。"
        actions={<SearchInput value={q} onChange={setQ} placeholder="过滤姓名、关系、项目" ariaLabel="搜索人" />}
      />
      <Card flush>
        <QueryView q={list} what="人" loading={<SkeletonList />}>
          {(ps) => {
            if (!ps.length) return <Empty title="还没有识别出相关的人" icon="☺" />;
            const rows = term
              ? ps.filter((p) => `${p.name} ${p.relation} ${p.projects.join(" ")}`.toLowerCase().includes(term))
              : ps;
            if (!rows.length) return <Empty title="没有匹配的协作者" icon="☺" />;
            return (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>姓名</th>
                      <th>关系</th>
                      <th>项目</th>
                      <th className="num">相关事项</th>
                      <th>最近</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <div className="row-gap">
                            <span className={`avatar av-${avatarTone(p.name)}`} aria-hidden="true">
                              {avatarInitial(p.name)}
                            </span>
                            <strong>{p.name}</strong>
                          </div>
                        </td>
                        <td>{p.relation || <span className="muted">—</span>}</td>
                        <td>
                          {p.projects.length ? (
                            <div className="ctx-why">
                              {p.projects.map((prj) => (
                                <span key={prj} className="chip">
                                  {prj}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td className="num">
                          {p.open_items ? (
                            <Link className="num-pill" to={`/items?q=${encodeURIComponent(p.name)}`}>
                              {p.open_items}
                            </Link>
                          ) : (
                            <span className="muted">0</span>
                          )}
                        </td>
                        <td>
                          <RelTime ts={p.last_seen} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }}
        </QueryView>
      </Card>
    </div>
  );
}

type DraftTab = "proposed,failed" | "approved,sent" | "discarded";

export function DraftsPage() {
  const [tab, setTab] = useState<DraftTab>("proposed,failed");
  const list = useQuery<CtxDraftView[]>(`/api/context/drafts?status=${tab}`, { tags: ["context"] });
  const cmd = useCommand();
  return (
    <div className="page">
      <PageHeader
        title="草稿"
        subtitle="我帮你起草的回复、跟进、Meego 评论和周报。只有你确认后，才会以你本人的身份发出。"
        actions={
          <button className="btn btn-sm" disabled={cmd.isPending("context.weekly_report")} onClick={() => void cmd.run("context.weekly_report", { days: 7 })}>
            <Icon name="file-text" size={13} />
            起草本周周报
          </button>
        }
      />
      <Tabs
        label="草稿状态"
        value={tab}
        onChange={setTab}
        items={[
          { key: "proposed,failed", label: "待确认" },
          { key: "approved,sent", label: "已发送" },
          { key: "discarded", label: "已丢弃" },
        ]}
      />
      <QueryView q={list} what="草稿" loading={<SkeletonList rows={3} />}>
        {(ds) => <DraftList drafts={ds} empty={<Empty title={tab === "proposed,failed" ? "没有待确认的草稿" : "没有草稿"} icon="✎" />} />}
      </QueryView>
    </div>
  );
}

const TIER_LABEL: Record<CtxConvTier, string> = {
  focus: "重点关注",
  digest: "低频汇总",
  cold: "仅 @我",
  muted: "已静音",
};

const TIER_TONE: Record<CtxConvTier, "success" | "info" | "neutral" | "muted"> = {
  focus: "success",
  digest: "info",
  cold: "neutral",
  muted: "muted",
};

const CHAT_TYPE_LABEL: Record<CtxConvFocusView["chat_type"], string> = {
  group: "群聊",
  p2p: "私聊",
  bot: "机器人",
  other: "其他",
};

const OVERRIDE_OPTIONS: { value: CtxConvOverride; label: string }[] = [
  { value: "auto", label: "自动分级" },
  { value: "focus", label: "固定重点关注" },
  { value: "digest", label: "设为低频汇总" },
  { value: "cold", label: "设为仅 @我" },
  { value: "muted", label: "静音" },
];

type ConvTab = "all" | CtxConvTier;

function formatDigestEta(ts: number | null): string {
  if (!ts) return "";
  const min = Math.ceil((ts - Date.now()) / 60_000);
  if (min <= 0) return "下轮汇总";
  if (min < 60) return `约 ${min} 分钟后汇总`;
  return `约 ${(min / 60).toFixed(1).replace(/\.0$/, "")} 小时后汇总`;
}

export function ConvsPage() {
  const [tab, setTab] = useState<ConvTab>("all");
  const [q, setQ] = useState("");
  const list = useQuery<CtxConvFocusView[]>("/api/context/convs", { tags: ["context"] });
  const cmd = useCommand();
  const counts = (list.data ?? []).reduce<Record<ConvTab, number>>(
    (acc, c) => {
      acc.all++;
      acc[c.tier]++;
      return acc;
    },
    { all: 0, focus: 0, digest: 0, cold: 0, muted: 0 },
  );
  const term = q.trim().toLowerCase();

  return (
    <div className="page">
      <PageHeader
        title="会话关注"
        subtitle="基于未关事项、活跃项目与近 14 天参与度自动分级：重点群实时跟进，大群攒批低频汇总，冷群仅在 @我 或我发言时触发。可随时手动覆盖。"
      />
      <div className="toolbar">
        <Tabs
          label="关注等级"
          value={tab}
          onChange={setTab}
          items={[
            { key: "all", label: "全部", count: counts.all },
            { key: "focus", label: "重点关注", count: counts.focus },
            { key: "digest", label: "低频汇总", count: counts.digest },
            { key: "cold", label: "仅 @我", count: counts.cold },
            { key: "muted", label: "已静音", count: counts.muted },
          ]}
        />
        <SearchInput value={q} onChange={setQ} placeholder="过滤会话、项目" ariaLabel="搜索会话" />
      </div>
      <Card flush>
        <QueryView q={list} what="会话" loading={<SkeletonList />}>
          {(cs) => {
            const byTier = tab === "all" ? cs : cs.filter((c) => c.tier === tab);
            const rows = term
              ? byTier.filter((c) => `${c.name} ${c.active_projects.join(" ")} ${c.why.join(" ")}`.toLowerCase().includes(term))
              : byTier;
            if (!rows.length) return <Empty title={term ? "没有匹配的会话" : "该分组下暂无会话"} icon="▤" />;
            return (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>会话</th>
                      <th>当前等级</th>
                      <th>判定依据与关联项目</th>
                      <th className="num">未关事项</th>
                      <th className="num">近 14 天</th>
                      <th>调整</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((c) => {
                      const key = `conv:${c.conv}`;
                      const busy = cmd.isPending(key);
                      const eta = formatDigestEta(c.next_digest_at);
                      const configDenied = c.tier === "muted" && c.override === "auto";
                      return (
                        <tr key={c.conv}>
                          <td>
                            <div className="row-gap">
                              <strong>{c.name}</strong>
                              <Pill tone="neutral">{CHAT_TYPE_LABEL[c.chat_type]}</Pill>
                            </div>
                            {c.last_msg > 0 && (
                              <div className="small muted">
                                最近活跃 <RelTime ts={c.last_msg} />
                                {c.pending_obs > 0 ? ` · 待处理 ${c.pending_obs} 条${eta ? `（${eta}）` : ""}` : ""}
                              </div>
                            )}
                          </td>
                          <td>
                            <div className="row-gap nowrap">
                              <Pill tone={TIER_TONE[c.tier]} dot>
                                {TIER_LABEL[c.tier]}
                              </Pill>
                              {c.override !== "auto" && <span className="small muted">手动</span>}
                              {configDenied && <span className="small muted">配置排除</span>}
                            </div>
                          </td>
                          <td>
                            <div className="small">{c.why.join("；") || "—"}</div>
                            {c.active_projects.length > 0 && <div className="small muted">项目：{c.active_projects.slice(0, 4).join("、")}</div>}
                          </td>
                          <td className="num nowrap">
                            {c.open_items}
                            {c.open_conflicts > 0 ? <span className="small muted"> / 冲突 {c.open_conflicts}</span> : null}
                          </td>
                          <td className="num small nowrap">
                            {c.obs_14d} 条
                            {(c.my_msgs_14d > 0 || c.at_me_14d > 0) && (
                              <div className="muted">
                                我 {c.my_msgs_14d} / @我 {c.at_me_14d}
                              </div>
                            )}
                          </td>
                          <td>
                            {configDenied ? (
                              <span className="small muted" title="命中 config.yaml 的 groups_deny，请先移除配置规则">
                                配置排除（不可改）
                              </span>
                            ) : (
                              <select
                                className="input input-sm"
                                aria-label={`调整 ${c.name} 的关注等级`}
                                value={c.override}
                                disabled={busy}
                                onChange={(e) => {
                                  const next = e.target.value as CtxConvOverride;
                                  void cmd.run("context.conv_focus", { conv: c.conv, mode: next, name: c.name }, { key });
                                }}
                              >
                                {OVERRIDE_OPTIONS.map((o) => (
                                  <option key={o.value} value={o.value}>
                                    {o.value === "auto" ? `自动（${TIER_LABEL[c.auto_tier]}）` : o.label}
                                  </option>
                                ))}
                              </select>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            );
          }}
        </QueryView>
      </Card>
    </div>
  );
}
