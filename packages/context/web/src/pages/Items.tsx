import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { CtxItemDetail, CtxItemKind, CtxItemView, DeliveryCapabilities } from "../api/types.ts";
import {
  deliveryStatusMeta,
  dispatchStateMeta,
  DraftList,
  EvidenceList,
  ItemList,
  ItemQuickActions,
  KIND_LABEL,
  KindPill,
  projectHref,
  sourceLabel,
} from "../components/context.tsx";
import { Icon } from "../components/icons.tsx";
import { Card, Dialog, Empty, ExternalLink, Field, PageHeader, Pill, QueryView, RelTime, SearchInput, SkeletonList, Tabs } from "../components/ui.tsx";
import { useCommand } from "../lib/command.ts";
import { absTime, pct } from "../lib/format.ts";
import { useMeta } from "../lib/meta.ts";
import { useQuery } from "../lib/query.ts";

type Status = "open" | "review" | "snoozed" | "done" | "dismissed" | "all";
const STATUS_TABS: { key: Status; label: string }[] = [
  { key: "open", label: "未完成" },
  { key: "review", label: "待确认" },
  { key: "snoozed", label: "稍后" },
  { key: "done", label: "已完成" },
  { key: "dismissed", label: "已忽略" },
  { key: "all", label: "全部" },
];

export function ItemsPage() {
  const [sp, setSp] = useSearchParams();
  const status = (sp.get("status") as Status) || "open";
  const kind = sp.get("kind") ?? "";
  const [q, setQ] = useState(sp.get("q") ?? "");
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n, { replace: true });
  };
  const qs = new URLSearchParams({ status, ...(kind ? { kind } : {}), ...(sp.get("q") ? { q: sp.get("q")! } : {}) });
  const list = useQuery<CtxItemView[]>(`/api/context/items?${qs}`, { tags: ["context"] });
  return (
    <div className="page">
      <PageHeader
        title="事项"
        subtitle="所有识别出来的待办、请求、承诺和风险。按重要程度排序，每件都能追溯到原始消息。"
        actions={list.data ? <span className="muted small">共 {list.data.length} 件</span> : undefined}
      />
      <div className="toolbar">
        <Tabs label="状态" value={status} onChange={(v) => set("status", v === "open" ? "" : v)} items={STATUS_TABS} />
        <div className="row-gap">
          <select className="input input-sm" aria-label="类型" value={kind} onChange={(e) => set("kind", e.target.value)}>
            <option value="">全部类型</option>
            {(Object.keys(KIND_LABEL) as CtxItemKind[]).map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
          <SearchInput
            value={q}
            onChange={(v) => {
              setQ(v);
              if (!v && sp.get("q")) set("q", "");
            }}
            onSubmit={() => set("q", q.trim())}
            onClear={() => set("q", "")}
            placeholder="搜索标题、对方、项目"
            ariaLabel="搜索事项"
          />
        </div>
      </div>
      <Card flush>
        <QueryView q={list} what="事项" loading={<SkeletonList />}>
          {(items) => (
            <>
              <ItemList items={items} ranked={status === "open"} empty={<Empty title={status === "review" ? "没有需要确认的识别结果" : "没有符合条件的事项"} icon="✓" />} />
              {items.length >= 500 && <p className="muted small card-pad">只显示前 500 件，请用搜索或筛选缩小范围。</p>}
            </>
          )}
        </QueryView>
      </Card>
    </div>
  );
}

function resolveDeliveryCapabilities(meta: ReturnType<typeof useMeta>): DeliveryCapabilities {
  return (
    meta.delivery_capabilities ?? {
      enabled: meta.features.delivery,
      harnesses: meta.harnesses,
      defaultHarness: meta.roles.default_harness,
      repos: meta.repos.map((r) => ({ alias: r.alias, hasVerify: Boolean(r.verify), provider: r.provider })),
    }
  );
}

function DelegateDialog({ it, caps, open, onClose }: { it: CtxItemDetail; caps: DeliveryCapabilities; open: boolean; onClose: () => void }) {
  const cmd = useCommand();
  const [harness, setHarness] = useState(caps.defaultHarness || "");
  const [repo, setRepo] = useState("");
  return (
    <Dialog
      open={open}
      title="交给 Agent 执行"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button
            className="btn btn-primary"
            disabled={!caps.enabled || cmd.isPending("delegate")}
            onClick={async () => {
              const r = await cmd.run("context.item_delegate", { id: it.id, harness: harness || undefined, repo: repo || undefined }, { key: "delegate" });
              if (r?.ok) onClose();
            }}
          >
            新建派单
          </button>
        </>
      }
    >
      <p className="small">会幂等委托给任务交付域执行，附带来自工作上下文的背景与原文链接。进度、patch 与提 PR 在飞书卡片闭环，状态与 PR 链接会自动同步回本事项。</p>
      <Field label="执行者" htmlFor="dl-h">
        <select id="dl-h" className="input" value={harness} onChange={(e) => setHarness(e.target.value)} data-autofocus>
          <option value="">默认{caps.defaultHarness ? `（${caps.defaultHarness}）` : ""}</option>
          {caps.harnesses.map((h) => (
            <option key={h} value={h}>
              {h}
            </option>
          ))}
        </select>
      </Field>
      <Field label="仓库" htmlFor="dl-r" hint="代码类任务选择仓库；其他任务可不选">
        <select id="dl-r" className="input" value={repo} onChange={(e) => setRepo(e.target.value)}>
          <option value="">不指定</option>
          {caps.repos.map((r) => {
            const tags = [r.provider, r.hasVerify ? "含验收" : ""].filter(Boolean).join(" · ");
            return (
              <option key={r.alias} value={r.alias}>
                {tags ? `${r.alias}（${tags}）` : r.alias}
              </option>
            );
          })}
        </select>
      </Field>
    </Dialog>
  );
}

export function ItemDetailPage() {
  const { id = "" } = useParams();
  const meta = useMeta();
  const caps = resolveDeliveryCapabilities(meta);
  const q = useQuery<CtxItemDetail>(`/api/context/items/${encodeURIComponent(id)}`, { tags: ["context"] });
  const [delegate, setDelegate] = useState(false);
  return (
    <div className="page page-detail">
      <div className="crumbs small">
        <Link to="/items">事项</Link>
        {q.data ? (
          <>
            <Icon name="chevron-right" size={12} />
            <span>{q.data.title}</span>
          </>
        ) : null}
      </div>
      <QueryView q={q} what="事项" loading={<SkeletonList rows={4} />}>
        {(it) => (
          <>
            <div className="eyebrow">
              <KindPill kind={it.kind} />
              <Pill tone={it.priority === "high" ? "warn" : "neutral"}>{{ high: "高优先级", medium: "中优先级", low: "低优先级" }[it.priority]}</Pill>
              {it.status !== "open" && <Pill tone="muted">{{ done: "已完成", dismissed: "已忽略", snoozed: "稍后" }[it.status]}</Pill>}
              {it.needs_review && (
                <Pill tone="warn" dot>
                  待确认
                </Pill>
              )}
            </div>
            <PageHeader title={it.title} />
            {it.next_step && (
              <div className="next-step-callout">
                <Icon name="arrow-right" size={14} />
                <span>建议下一步：{it.next_step}</span>
              </div>
            )}
            <div className="grid-overview">
              <div className="col-main">
                <Card title="原始消息与依据">
                  <EvidenceList ev={it.evidence} />
                </Card>
                {it.delegations && it.delegations.length > 0 && (
                  <Card title="Agent 委托记录">
                    <ul className="attn-list">
                      {it.delegations.map((d) => {
                        const st = dispatchStateMeta(d.state);
                        const dlv = deliveryStatusMeta(d.delivery);
                        const hasPrUrl = Boolean(d.delivery_url && /^https?:\/\//i.test(d.delivery_url));
                        return (
                          <li key={d.dispatch_id} className="attn-item">
                            <div className="attn-head">
                              <Pill tone={st.tone} dot>
                                {st.label}
                              </Pill>
                              {d.delivery !== "none" && <Pill tone={dlv.tone}>{dlv.label}</Pill>}
                              <code className="small">{d.dispatch_id}</code>
                              {hasPrUrl && <ExternalLink href={d.delivery_url}>查看 PR</ExternalLink>}
                              <span className="spacer" />
                              <span className="muted small">
                                rev {d.rev} · <RelTime ts={d.updated} />
                              </span>
                            </div>
                            {d.summary && <div className="attn-reason">{d.summary}</div>}
                          </li>
                        );
                      })}
                    </ul>
                  </Card>
                )}
                {(it.drafts.length > 0 || it.draft_kind) && (
                  <Card title="草稿">
                    <DraftList drafts={it.drafts} empty={<p className="muted small">还没有草稿。点「起草」让我按上下文帮你写一版，确认后才会发出。</p>} />
                  </Card>
                )}
              </div>
              <div className="col-side">
                <Card title="操作">
                  <div className="detail-actions">
                    <ItemQuickActions it={it} />
                    {caps.enabled && it.actions.includes("context.item_delegate") && (
                      <div className="detail-delegate-box">
                        <span className="muted small">自动处理或代码修改</span>
                        <button className="btn btn-sm" onClick={() => setDelegate(true)}>
                          <Icon name="bot" size={13} />
                          交给 Agent…
                        </button>
                      </div>
                    )}
                  </div>
                </Card>
                <Card title="信息">
                  <dl className="kv kv-ledger">
                    <dt>状态</dt>
                    <dd>
                      {{ open: "未完成", done: "已完成", dismissed: "已忽略", snoozed: "稍后" }[it.status]}
                      {it.status === "snoozed" && it.snooze_until && <RelTime ts={it.snooze_until} prefix=" · " />}
                      {it.close_reason && <div className="muted small">{it.close_reason}</div>}
                    </dd>
                    {it.project_name && (
                      <>
                        <dt>项目</dt>
                        <dd>
                          <Link to={projectHref(it.project_id)}>{it.project_name}</Link>
                        </dd>
                      </>
                    )}
                    {it.counterpart && (
                      <>
                        <dt>对方</dt>
                        <dd>{it.counterpart}</dd>
                      </>
                    )}
                    {it.due && (
                      <>
                        <dt>截止</dt>
                        <dd>{absTime(it.due).slice(0, 16)}</dd>
                      </>
                    )}
                    <dt>优先级</dt>
                    <dd>{{ high: "高", medium: "中", low: "低" }[it.priority]}</dd>
                    <dt>来源</dt>
                    <dd>
                      {sourceLabel(it.source)} {it.url && <ExternalLink href={it.url}>打开</ExternalLink>}
                    </dd>
                    <dt>首次出现</dt>
                    <dd>
                      <RelTime ts={it.first_seen} />
                    </dd>
                    <dt>识别把握</dt>
                    <dd>
                      <div className="conf-meter">
                        <span className="conf-meter-track" aria-hidden="true">
                          <span className="conf-meter-fill" style={{ width: `${Math.round((it.confidence ?? 0) * 100)}%` }} />
                        </span>
                        <span>{pct(it.confidence)}</span>
                        {it.needs_review && <Pill tone="warn">待确认</Pill>}
                      </div>
                    </dd>
                    <dt>排序依据</dt>
                    <dd>
                      <div className="ctx-why">
                        {it.why.map((w) => (
                          <span key={w} className="chip">
                            {w}
                          </span>
                        ))}
                        <Pill tone="neutral">{it.score} 分</Pill>
                      </div>
                    </dd>
                  </dl>
                </Card>
              </div>
            </div>
            <DelegateDialog it={it} caps={caps} open={delegate} onClose={() => setDelegate(false)} />
          </>
        )}
      </QueryView>
    </div>
  );
}
