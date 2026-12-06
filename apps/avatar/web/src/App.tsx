import { useCallback, useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import {
  BrandMark,
  ContextWebBridge,
  ConvsPage,
  DraftsPage,
  Icon,
  type IconName,
  invalidateContextQueries,
  ItemDetailPage,
  ItemsPage,
  KnowledgePage,
  onContextUnauthorized,
  PeoplePage,
  ProjectDetailPage,
  ProjectsPage,
  ThemeToggle,
  TodayPage,
  UpdatesPage,
} from "../../../../packages/context/web/src/index.ts";
import { ApiRequestError, api, onUnauthorized } from "./api/client.ts";
import type { Meta, ServerEvent } from "./api/types.ts";
import { ErrorState, Loading } from "./components/ui.tsx";
import { eventTags, LiveProvider, useServerEvents, type LiveState } from "./lib/events.ts";
import { MetaProvider } from "./lib/meta.ts";
import { useQuery } from "./lib/query.ts";
import { useToast } from "./lib/toast.tsx";
import { HealthPage } from "./pages/Health.tsx";
import { JobsPage } from "./pages/Jobs.tsx";
import { NeedLogin } from "./pages/NeedLogin.tsx";
import { NotFound } from "./pages/NotFound.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { SetupPage } from "./pages/Setup.tsx";
import { UsagePage } from "./pages/Usage.tsx";

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  show: (m: Meta) => boolean;
  end?: boolean;
  secondary?: boolean;
  /** 启用工作上下文时，通用平台运维页收进“运维”分组 */
  more?: boolean;
}

const ctx = (m: Meta) => !!m.features.context;

const NAV: NavItem[] = [
  { to: "/", label: "今天", icon: "sun", show: ctx, end: true },
  { to: "/projects", label: "项目", icon: "layers", show: ctx },
  { to: "/items", label: "事项", icon: "check-square", show: ctx },
  { to: "/drafts", label: "草稿", icon: "pen", show: ctx },
  { to: "/knowledge", label: "知识", icon: "book", show: ctx, secondary: true },
  { to: "/updates", label: "动态", icon: "activity", show: ctx, secondary: true },
  { to: "/people", label: "人", icon: "users", show: ctx, secondary: true },
  { to: "/convs", label: "会话", icon: "messages", show: ctx, secondary: true },
  { to: "/", label: "健康", icon: "heart", show: (m) => !ctx(m), end: true },
  { to: "/jobs", label: "作业", icon: "clock", show: () => true, more: true },
  { to: "/health", label: "健康", icon: "heart", show: ctx, more: true },
  { to: "/usage", label: "花费", icon: "coins", show: (m) => m.features.usage, more: true },
  { to: "/settings", label: "设置", icon: "sliders", show: (m) => m.features.settings, more: true },
  { to: "/setup", label: "初始化向导", icon: "shield-check", show: (m) => m.features.doctor, more: true },
];

const LIVE_LABEL: Record<LiveState, string> = {
  connecting: "正在连接实时更新…",
  open: "实时更新已连接",
  reconnecting: "实时更新断开，重连中…",
  off: "实时更新不可用",
};

function Shell({ meta, live }: { meta: Meta; live: LiveState }) {
  const [menu, setMenu] = useState(false);
  const loc = useLocation();
  const toast = useToast();
  useEffect(() => setMenu(false), [loc.pathname]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);
  const logout = async () => {
    try {
      await api.logout();
    } finally {
      window.location.reload();
    }
  };
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>
      <header className="topbar">
        <button className="icon-btn menu-btn" aria-label={menu ? "关闭导航" : "打开导航"} aria-expanded={menu} aria-controls="sidenav" onClick={() => setMenu((v) => !v)}>
          <Icon name={menu ? "x" : "menu"} size={18} />
        </button>
        <span className="brand">
          <BrandMark variant="avatar" />
          Avatar
        </span>
        <span className={`live-dot live-${live}`} title={LIVE_LABEL[live]} aria-label={LIVE_LABEL[live]} role="img" />
      </header>
      <nav id="sidenav" className={`sidenav ${menu ? "sidenav-open" : ""}`} aria-label="主导航">
        <div className="sidenav-brand">
          <BrandMark variant="avatar" />
          <div>
            <div className="brand-name">Avatar</div>
            <div className="brand-sub">{ctx(meta) ? "你的工作上下文" : "平台运维控制台"}</div>
          </div>
        </div>
        <ul>
          {NAV.filter((n) => n.show(meta)).map((n, i, all) => (
            <li key={`${n.to}-${n.label}`}>
              {ctx(meta) && n.secondary && !all[i - 1]?.secondary && <div className="nav-group">上下文</div>}
              {ctx(meta) && n.more && !all[i - 1]?.more && <div className="nav-group">平台运维</div>}
              <NavLink to={n.to} end={n.end} className={({ isActive }) => `nav-link ${isActive ? "nav-active" : ""}`}>
                <span className="nav-icon" aria-hidden="true">
                  <Icon name={n.icon} size={15} />
                </span>
                {n.label}
              </NavLink>
            </li>
          ))}
        </ul>
        <div className="sidenav-foot">
          <div className={`live live-${live}`}>
            <span className={`live-dot live-${live}`} aria-hidden="true" />
            {LIVE_LABEL[live]}
          </div>
          <ThemeToggle />
          <div className="sidenav-foot-meta">
            <span className="muted small">版本 {meta.version}</span>
            <button className="btn btn-link small" onClick={() => void logout()}>
              退出登录
            </button>
          </div>
        </div>
      </nav>
      {menu && <div className="nav-scrim" onClick={() => setMenu(false)} aria-hidden="true" />}
      <main id="main" className="main" tabIndex={-1}>
        <ContextWebBridge meta={meta} live={live} onToast={toast.push}>
          <Routes>
            <Route path="/" element={ctx(meta) ? <TodayPage /> : <HealthPage />} />
            <Route path="/today" element={<Navigate to="/" replace />} />
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/projects/:id" element={<ProjectDetailPage />} />
            <Route path="/items" element={<ItemsPage />} />
            <Route path="/items/:id" element={<ItemDetailPage />} />
            <Route path="/knowledge" element={<KnowledgePage />} />
            <Route path="/updates" element={<UpdatesPage />} />
            <Route path="/people" element={<PeoplePage />} />
            <Route path="/convs" element={<ConvsPage />} />
            <Route path="/drafts" element={<DraftsPage />} />
            <Route path="/jobs" element={<JobsPage />} />
            <Route path="/health" element={<HealthPage />} />
            <Route path="/usage" element={<UsagePage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/setup" element={<SetupPage />} />
            <Route path="/login" element={<Navigate to="/" replace />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </ContextWebBridge>
      </main>
    </div>
  );
}

/** 鉴权与元数据：401 → 需要登录；其余错误 → 整页错误；之后才渲染控制台。 */
export function App({ live: liveOverride }: { live?: boolean } = {}) {
  const [needLogin, setNeedLogin] = useState(false);
  useEffect(() => {
    const offHost = onUnauthorized(() => setNeedLogin(true));
    const offCtx = onContextUnauthorized(() => setNeedLogin(true));
    return () => {
      offHost();
      offCtx();
    };
  }, []);
  const meta = useQuery<Meta>("/api/meta", { tags: ["meta"] });
  const unauthorized = needLogin || (meta.error instanceof ApiRequestError && meta.error.unauthorized);
  const onEvent = useCallback((e: ServerEvent) => {
    invalidateContextQueries(eventTags(e));
  }, []);
  const onReconnect = useCallback(() => {
    invalidateContextQueries("all");
  }, []);
  const live = useServerEvents(!!meta.data && !unauthorized && liveOverride !== false, { onEvent, onReconnect });

  if (unauthorized) return <NeedLogin onRetry={() => (setNeedLogin(false), void meta.refetch())} />;
  if (!meta.data) {
    return (
      <div className="boot">
        {meta.error ? <ErrorState error={meta.error} onRetry={() => void meta.refetch()} /> : <Loading label="正在连接控制台…" />}
      </div>
    );
  }
  return (
    <MetaProvider value={meta.data}>
      <LiveProvider value={live}>
        <Shell meta={meta.data} live={live} />
      </LiveProvider>
    </MetaProvider>
  );
}
