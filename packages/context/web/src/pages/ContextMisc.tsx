import { useState } from "react";
import { Link } from "react-router-dom";
import type { CtxConvFocusView, CtxConvOverride, CtxConvTier, CtxDraftView, CtxKnowledgeView, CtxPersonView, CtxUpdateView } from "../api/types.ts";
import { DraftList, EvidenceList, projectHref } from "../components/context.tsx";
import { Card, Collapsible, Empty, PageHeader, Pill, QueryView, RelTime, Tabs } from "../components/ui.tsx";
import { useCommand } from "../lib/command.ts";
import { useQuery } from "../lib/query.ts";
import { KNOW_KIND } from "./Projects.tsx";

export function KnowledgePage() {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const list = useQuery<CtxKnowledgeView[]>(`/api/context/knowledge${term ? `?q=${encodeURIComponent(term)}` : ""}`, { tags: ["context"] });
  const cmd = useCommand();
  return (
    <div className="page">
      <PageHeader
        title="知识"
        subtitle="从讨论和会议里沉淀的决策、结论、做法和关键文档。每条都能回到原文。"
        actions={
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setTerm(q.trim());
            }}
          >
            <input className="input input-sm search" type="search" placeholder="搜索知识" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索知识" />
          </form>
        }
      />
      <QueryView q={list} what="知识">
        {(ks) =>
          ks.length ? (
            <div className="know-grid">
              {ks.map((k) => (
                <Card key={k.id}>
                  <div className="row-gap">
                    <Pill tone={k.kind === "decision" ? "success" : "info"}>{KNOW_KIND[k.kind] ?? k.kind}</Pill>
                    <strong>{k.title}</strong>
                  </div>
                  <div className="wrap">{k.content}</div>
                  <div className="row-gap small muted">
                    {k.project_name && <Link to={projectHref(k.project_id)}>{k.project_name}</Link>}
                    <RelTime ts={k.updated} prefix="更新于 " />
                    <span className="spacer" />
                    <button className="btn btn-sm btn-ghost" disabled={cmd.isPending(`k:${k.id}`)} onClick={() => void cmd.run("context.feedback", { entity: "knowledge", id: k.id, verdict: "wrong" }, { key: `k:${k.id}` })}>
                      不对，删除
                    </button>
                  </div>
                  <Collapsible summary={`依据 ${k.evidence.length}`}>
                    <EvidenceList ev={k.evidence} />
                  </Collapsible>
                </Card>
              ))}
            </div>
          ) : (
            <Empty title={term ? "没有匹配的知识" : "还没有沉淀知识"} icon="❖" />
          )
        }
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
      <QueryView q={list} what="动态">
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
                <Card key={day} title={day}>
                  <ul className="upd-list">
                    {items.map((u) => (
                      <li key={u.id}>
                        <div className="small muted">
                          <RelTime ts={u.time} /> {u.project_name && <Link to={projectHref(u.project_id)}>{u.project_name}</Link>}
                        </div>
                        <div>{u.summary}</div>
                        {u.evidence.length > 0 && (
                          <Collapsible summary="原文">
                            <EvidenceList ev={u.evidence} />
                          </Collapsible>
                        )}
                      </li>
                    ))}
                  </ul>
                </Card>
              ))}
            </>
          );
        }}
      </QueryView>
    </div>
  );
}

export function PeoplePage() {
  const list = useQuery<CtxPersonView[]>("/api/context/people", { tags: ["context"] });
  return (
    <div className="page">
      <PageHeader title="人" subtitle="和你一起工作的人：关系、共同的项目、还有几件事和他有关。" />
      <Card>
        <QueryView q={list} what="人">
          {(ps) =>
            ps.length ? (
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
                  {ps.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.name}</strong>
                      </td>
                      <td>{p.relation || <span className="muted">—</span>}</td>
                      <td className="small">{p.projects.join("、") || <span className="muted">—</span>}</td>
                      <td className="num">{p.open_items ? <Link to={`/items?q=${encodeURIComponent(p.name)}`}>{p.open_items}</Link> : 0}</td>
                      <td>
                        <RelTime ts={p.last_seen} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <Empty title="还没有识别出相关的人" icon="☺" />
            )
          }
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
      <QueryView q={list} what="草稿">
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

const TIER_TONE: Record<CtxConvTier, "success" | "info" | "neutral" | "warn"> = {
  focus: "success",
  digest: "info",
  cold: "neutral",
  muted: "warn",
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

  return (
    <div className="page">
      <PageHeader
        title="会话关注"
        subtitle="基于未关事项、活跃项目与近 14 天参与度自动分级：重点群实时跟进，大群攒批低频汇总，冷群仅在 @我 或我发言时触发。可随时手动覆盖。"
      />
      <Tabs
        label="关注等级"
        value={tab}
        onChange={setTab}
        items={[
          { key: "all", label: `全部（${counts.all}）` },
          { key: "focus", label: `重点关注（${counts.focus}）` },
          { key: "digest", label: `低频汇总（${counts.digest}）` },
          { key: "cold", label: `仅 @我（${counts.cold}）` },
          { key: "muted", label: `已静音（${counts.muted}）` },
        ]}
      />
      <Card>
        <QueryView q={list} what="会话">
          {(cs) => {
            const rows = tab === "all" ? cs : cs.filter((c) => c.tier === tab);
            if (!rows.length) return <Empty title="该分组下暂无会话" icon="▤" />;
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
                            <div className="row-gap">
                              <Pill tone={TIER_TONE[c.tier]}>{TIER_LABEL[c.tier]}</Pill>
                              {c.override !== "auto" && <span className="small muted">手动</span>}
                              {configDenied && <span className="small muted">配置排除</span>}
                            </div>
                          </td>
                          <td>
                            <div className="small">{c.why.join("；") || "—"}</div>
                            {c.active_projects.length > 0 && <div className="small muted">项目：{c.active_projects.slice(0, 4).join("、")}</div>}
                          </td>
                          <td className="num">
                            {c.open_items}
                            {c.open_conflicts > 0 ? <span className="small muted"> / 冲突 {c.open_conflicts}</span> : null}
                          </td>
                          <td className="num small">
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
