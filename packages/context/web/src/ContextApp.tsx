import { useCallback, useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ApiRequestError, api, onUnauthorized } from "./api/client.ts";
import type { Meta } from "./api/types.ts";
import { BrandMark, Icon, type IconName } from "./components/icons.tsx";
import { ErrorState, Loading } from "./components/ui.tsx";
import { LiveProvider, useServerEvents, type LiveState } from "./lib/events.ts";
import { MetaProvider } from "./lib/meta.ts";
import { useQuery } from "./lib/query.ts";
import { ThemeToggle } from "./lib/theme.tsx";
import { ConvsPage, DraftsPage, KnowledgePage, PeoplePage, UpdatesPage } from "./pages/ContextMisc.tsx";
import { ItemDetailPage, ItemsPage } from "./pages/Items.tsx";
import { NeedLogin } from "./pages/NeedLogin.tsx";
import { NotFound } from "./pages/NotFound.tsx";
import { ProjectDetailPage, ProjectsPage } from "./pages/Projects.tsx";
import { TodayPage } from "./pages/Today.tsx";

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  end?: boolean;
  secondary?: boolean;
}

const NAV: NavItem[] = [
  { to: "/", label: "今天", icon: "sun", end: true },
  { to: "/projects", label: "项目", icon: "layers" },
  { to: "/items", label: "事项", icon: "check-square" },
  { to: "/drafts", label: "草稿", icon: "pen" },
  { to: "/knowledge", label: "知识", icon: "book", secondary: true },
  { to: "/updates", label: "动态", icon: "activity", secondary: true },
  { to: "/people", label: "人", icon: "users", secondary: true },
  { to: "/convs", label: "会话", icon: "messages", secondary: true },
];

const LIVE_LABEL: Record<LiveState, string> = {
  connecting: "正在连接实时更新…",
  open: "实时更新已连接",
  reconnecting: "实时更新断开，重连中…",
  off: "实时更新不可用",
};

function ContextShell({ meta, live }: { meta: Meta; live: LiveState }) {
  const [menu, setMenu] = useState(false);
  const loc = useLocation();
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
        <button
          className="icon-btn menu-btn"
          aria-label={menu ? "关闭导航" : "打开导航"}
          aria-expanded={menu}
          aria-controls="sidenav"
          onClick={() => setMenu((v) => !v)}
        >
          <Icon name={menu ? "x" : "menu"} size={18} />
        </button>
        <span className="brand">
          <BrandMark variant="context" />
          工作上下文
        </span>
        <span className={`live-dot live-${live}`} title={LIVE_LABEL[live]} aria-label={LIVE_LABEL[live]} role="img" />
      </header>
      <nav id="sidenav" className={`sidenav ${menu ? "sidenav-open" : ""}`} aria-label="主导航">
        <div className="sidenav-brand">
          <BrandMark variant="context" />
          <div>
            <div className="brand-name">Context</div>
            <div className="brand-sub">工作上下文看板</div>
          </div>
        </div>
        <ul>
          {NAV.map((n, i, all) => (
            <li key={n.to}>
              {n.secondary && !all[i - 1]?.secondary && <div className="nav-group">上下文</div>}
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
        <Routes>
          <Route path="/" element={<TodayPage />} />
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
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </div>
  );
}

/** 独立工作上下文 Web 看板入口（供 `context serve` 托管）。 */
export function ContextApp({ live: liveOverride }: { live?: boolean } = {}) {
  const [needLogin, setNeedLogin] = useState(false);
  useEffect(() => onUnauthorized(() => setNeedLogin(true)), []);
  const meta = useQuery<Meta>("/api/meta", { tags: ["meta"] });
  const unauthorized = needLogin || (meta.error instanceof ApiRequestError && meta.error.unauthorized);
  const onEvent = useCallback(() => undefined, []);
  const live = useServerEvents(!!meta.data && !unauthorized && liveOverride !== false, { onEvent });

  if (unauthorized) return <NeedLogin onRetry={() => (setNeedLogin(false), void meta.refetch())} />;
  if (!meta.data) {
    return (
      <div className="boot">
        {meta.error ? <ErrorState error={meta.error} onRetry={() => void meta.refetch()} /> : <Loading label="正在连接工作上下文服务…" />}
      </div>
    );
  }
  return (
    <MetaProvider value={meta.data}>
      <LiveProvider value={live}>
        <ContextShell meta={meta.data} live={live} />
      </LiveProvider>
    </MetaProvider>
  );
}
