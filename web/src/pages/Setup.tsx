import { useState } from "react";
import { Link } from "react-router-dom";
import type { DoctorCheck, DoctorReport, SetupEventChecklistItem, SetupStatusView } from "../api/types.ts";
import { Markdown } from "../components/Markdown.tsx";
import { Bar, Card, PageHeader, Pill, QueryView, RelTime, Spinner, Unavailable } from "../components/ui.tsx";
import { useCommand } from "../lib/command.ts";
import type { Tone } from "../lib/format.ts";
import { useMeta } from "../lib/meta.ts";
import { useQuery } from "../lib/query.ts";

const STATUS: Record<DoctorCheck["status"], { label: string; tone: Tone; icon: string }> = {
  ok: { label: "通过", tone: "success", icon: "✓" },
  warn: { label: "注意", tone: "warn", icon: "!" },
  fail: { label: "未通过", tone: "danger", icon: "✕" },
  skip: { label: "跳过", tone: "muted", icon: "–" },
};

function Check({ c, n }: { c: DoctorCheck; n: number }) {
  const s = STATUS[c.status];
  const needsFix = c.status === "fail" || c.status === "warn";
  return (
    <li className={`check-step check-${c.status}`}>
      <span className={`check-badge badge-${s.tone}`} aria-hidden>
        {s.icon}
      </span>
      <div className="check-body">
        <div className="row-gap">
          <span className="muted small">第 {n} 步</span>
          <strong>{c.title}</strong>
          <Pill tone={s.tone}>{s.label}</Pill>
        </div>
        {c.detail && <div className="small check-detail">{c.detail}</div>}
        {c.fix && needsFix && (
          <div className="fix">
            <div className="fix-title">怎么修</div>
            <Markdown text={c.fix} />
          </div>
        )}
      </div>
    </li>
  );
}

function EventGroup({ title, hint, items }: { title: string; hint: string; items: SetupEventChecklistItem[] }) {
  if (!items.length) return null;
  return (
    <div className="setup-event-group">
      <div className="setup-event-head">
        <strong>{title}</strong>
        <span className="muted small">{hint}</span>
      </div>
      <ul className="setup-event-list">
        {items.map((ev) => (
          <li key={ev.key} className="setup-event-item">
            <code>{ev.key}</code>
            <span className="small check-detail">{ev.what}</span>
            <span className="spacer" />
            <Pill tone={ev.enabled ? "info" : "muted"}>{ev.enabled ? "配置已开启" : "已关闭"}</Pill>
          </li>
        ))}
      </ul>
    </div>
  );
}

function HandshakeRow({ s }: { s: SetupStatusView }) {
  const meta = useMeta();
  const cmd = useCommand();
  const sending = cmd.isPending("setup.send_test_card");

  if (!s.cards_enabled) {
    const sentNotify = Boolean(s.handshake.last_sent_at);
    return (
      <li className="setup-action-row">
        <span className={`check-badge ${sentNotify ? "badge-success" : "badge-muted"}`} aria-hidden>
          {sentNotify ? "✓" : "1"}
        </span>
        <div className="check-body">
          <div className="row-gap">
            <strong>飞书私信联通验证</strong>
            <Pill tone={sentNotify ? "success" : "muted"}>{sentNotify ? "已发测试私信" : "卡片未启用"}</Pill>
          </div>
          <div className="small check-detail">
            {sentNotify && s.handshake.last_sent_at ? (
              <>
                已发送测试私信（<RelTime ts={s.handshake.last_sent_at} />）。当前配置未启用交互卡片（<code>cards.enabled = false</code>），跳过按钮回调验证。
              </>
            ) : (
              "当前配置未启用飞书交互卡片，仅可发送一条私信测试机器人投递通道。"
            )}
          </div>
        </div>
        <div className="setup-action-cta">
          <button
            className="btn btn-sm btn-primary"
            disabled={sending || !meta.owner.open_id}
            onClick={() => void cmd.run("setup.send_test_card", {})}
          >
            {sending && <Spinner label="发送中" />}
            发送测试私信
          </button>
        </div>
      </li>
    );
  }

  return (
    <li className="setup-action-row">
      <span className={`check-badge ${s.handshake.verified ? "badge-success" : "badge-muted"}`} aria-hidden>
        {s.handshake.verified ? "✓" : "1"}
      </span>
      <div className="check-body">
        <div className="row-gap">
          <strong>飞书双向通信验证</strong>
          <Pill tone={s.handshake.verified ? "success" : s.handshake.last_sent_at ? "warn" : "muted"}>
            {s.handshake.verified ? "已打通" : s.handshake.last_sent_at ? "待点击卡片按钮" : "尚未验证"}
          </Pill>
        </div>
        <div className="small check-detail">
          {s.handshake.verified && s.handshake.last_verified_at ? (
            <>
              已收到你在飞书点击的卡片回调（<RelTime ts={s.handshake.last_verified_at} />），长连接与按钮回调正常。
            </>
          ) : s.handshake.last_sent_at ? (
            <>
              已发送联通测试卡（<RelTime ts={s.handshake.last_sent_at} />）。请到飞书点击按钮，成功后这里会自动变绿。
            </>
          ) : (
            "向你的飞书发一张测试卡片，点一下按钮即可确认机器人私信与 card.action.trigger 回调已生效。"
          )}
        </div>
      </div>
      <div className="setup-action-cta">
        <button
          className="btn btn-sm btn-primary"
          disabled={sending || !meta.owner.open_id}
          onClick={() => void cmd.run("setup.send_test_card", {})}
        >
          {sending && <Spinner label="发送中" />}
          {s.handshake.verified ? "再次测试" : "发送联通测试卡"}
        </button>
      </div>
    </li>
  );
}

export function SetupPage() {
  const meta = useMeta();
  const cmd = useCommand();
  // 轻量实时状态（<1ms）与重型外部体检（/api/doctor）解耦，避免 SSE 高频刷新触发多轮外部子进程探测
  const statusQ = useQuery<SetupStatusView>(meta.features.doctor ? "/api/setup/status" : null, { tags: ["setup"] });
  const doctorQ = useQuery<DoctorReport>(meta.features.doctor ? "/api/doctor" : null, { tags: ["doctor"] });
  const [eventsOpenOverride, setEventsOpenOverride] = useState<boolean | null>(null);

  const checking = statusQ.loading || statusQ.refreshing || doctorQ.loading || doctorQ.refreshing;
  const refetchAll = () => {
    void statusQ.refetch();
    void doctorQ.refetch();
  };

  return (
    <div className="page">
      <PageHeader
        title="初始化向导"
        subtitle="核对飞书双向通信、完成首轮采集、查看事件与回调配置及环境体检。"
        actions={
          meta.features.doctor ? (
            <button className="btn btn-primary" onClick={refetchAll} disabled={checking}>
              {checking && <Spinner label="检查中" />}
              重新检查
            </button>
          ) : undefined
        }
      />
      {!meta.features.doctor ? (
        <Unavailable what="体检" />
      ) : (
        <>
          <QueryView q={doctorQ} what="体检">
            {(r) => {
              const done = r.checks.filter((c) => c.status === "ok" || c.status === "skip").length;
              const fails = r.checks.filter((c) => c.status === "fail").length;
              return (
                <Card>
                  <div className="setup-summary">
                    <div className={`setup-icon ${r.ready ? "ok" : "todo"}`} aria-hidden>
                      {r.ready ? "✓" : `${done}/${r.checks.length}`}
                    </div>
                    <div className="setup-text">
                      <strong>{r.ready ? "一切就绪" : fails ? `还有 ${fails} 项没有通过` : "基本就绪，有几项需要注意"}</strong>
                      <span className="muted small">
                        {r.ready ? "常驻进程可以正常收事件、派单和写回飞书了。" : "修好之后点右上角的「重新检查」，或在终端运行 bin/pa setup 一键修复。"}
                      </span>
                      <Bar value={done} max={r.checks.length || 1} tone={r.ready ? "success" : "info"} label="检查通过进度" />
                    </div>
                  </div>
                </Card>
              );
            }}
          </QueryView>

          <QueryView q={statusQ} what="就绪清单">
            {(s) => {
              const refreshingCtx = s.context.running || cmd.isPending("context.refresh");
              const eventsOnly = s.events.filter((e) => e.kind === "event");
              const callbacksOnly = s.events.filter((e) => e.kind === "callback");
              const detailsOpen = eventsOpenOverride ?? !s.handshake.verified;

              return (
                <>
                  <Card title="快速就绪清单">
                    <ul className="setup-actions-list">
                      <HandshakeRow s={s} />

                      {s.context.enabled && (
                        <li className="setup-action-row">
                          <span className={`check-badge ${s.context.last_cycle ? "badge-success" : "badge-muted"}`} aria-hidden>
                            {s.context.last_cycle ? "✓" : "2"}
                          </span>
                          <div className="check-body">
                            <div className="row-gap">
                              <strong>工作上下文首轮采集</strong>
                              <Pill tone={s.context.last_cycle ? "success" : s.context.running ? "info" : "muted"}>
                                {s.context.running ? "采集中" : s.context.last_cycle ? "已采集" : "尚未采集"}
                              </Pill>
                            </div>
                            <div className="small check-detail">
                              {s.context.last_cycle ? (
                                <>
                                  上次更新：<RelTime ts={s.context.last_cycle} />；常驻进程会按调度自动刷新。
                                </>
                              ) : (
                                "立即采集最近几天的飞书消息、Meego、妙记、日历与任务，让「今天」页立刻有内容。"
                              )}
                            </div>
                          </div>
                          <div className="setup-action-cta row-gap">
                            <button
                              className="btn btn-sm"
                              disabled={refreshingCtx}
                              onClick={() => void cmd.run("context.refresh", {})}
                            >
                              {refreshingCtx && <Spinner label="采集中" />}
                              {refreshingCtx ? "采集中…" : "立即采集一轮"}
                            </button>
                            {s.context.last_cycle && (
                              <Link className="btn btn-sm btn-link" to="/">
                                去「今天」
                              </Link>
                            )}
                          </div>
                        </li>
                      )}

                      <li className="setup-action-row">
                        <span className={`check-badge ${s.repos_count > 0 ? "badge-success" : "badge-muted"}`} aria-hidden>
                          {s.repos_count > 0 ? "✓" : s.context.enabled ? "3" : "2"}
                        </span>
                        <div className="check-body">
                          <div className="row-gap">
                            <strong>代码仓库与偏好设置</strong>
                            <Pill tone={s.repos_count > 0 ? "success" : "muted"}>
                              {s.repos_count > 0 ? `已配 ${s.repos_count} 个仓库` : "可选"}
                            </Pill>
                          </div>
                          <div className="small check-detail">
                            配置派单仓库别名、校验命令（verify）、交付平台与免打扰时段；终端交互登录或个人 Web 网关可运行{" "}
                            <code>bin/pa setup</code>。
                          </div>
                        </div>
                        <div className="setup-action-cta">
                          {meta.features.settings && (
                            <Link className="btn btn-sm" to="/settings">
                              打开设置
                            </Link>
                          )}
                        </div>
                      </li>
                    </ul>
                  </Card>

                  <Card title="飞书开发者后台事件与回调对照">
                    <details
                      className="setup-events-details"
                      open={detailsOpen}
                      onToggle={(e) => setEventsOpenOverride((e.currentTarget as HTMLDetailsElement).open)}
                    >
                      <summary className="small muted">
                        如果私聊机器人或飞书卡片按钮无响应，请对照核查以下 {s.events.length} 项长连接订阅，并在开发者后台「版本管理与发布」中发布新版本。
                      </summary>
                      <div className="setup-events-grid">
                        <EventGroup title="事件配置（使用长连接接收事件）" hint="应用 → 事件与回调 → 事件配置" items={eventsOnly} />
                        <EventGroup title="回调配置（使用长连接接收回调）" hint="应用 → 事件与回调 → 回调配置" items={callbacksOnly} />
                      </div>
                    </details>
                  </Card>
                </>
              );
            }}
          </QueryView>

          {doctorQ.data && (
            <Card title="完整环境体检项">
              <ol className="check-steps" aria-busy={doctorQ.refreshing}>
                {doctorQ.data.checks.map((c, i) => (
                  <Check key={c.id} c={c} n={i + 1} />
                ))}
              </ol>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
