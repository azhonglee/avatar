import { createElement, type ReactNode } from "react";
import type { Meta } from "./api/types.ts";
import { LiveProvider, type LiveState } from "./lib/events.ts";
import { MetaProvider } from "./lib/meta.ts";
import { ToastBridgeProvider, ToastProvider, type Toast, type ToastKind } from "./lib/toast.tsx";
import "./styles.css";

export { ContextApp } from "./ContextApp.tsx";
export { onUnauthorized as onContextUnauthorized } from "./api/client.ts";
export { BrandMark, Icon } from "./components/icons.tsx";
export type { IconName } from "./components/icons.tsx";
export { invalidate as invalidateContextQueries } from "./lib/query.ts";
export { initTheme, ThemeToggle } from "./lib/theme.tsx";
export type { ThemeMode } from "./lib/theme.tsx";
export { ConvsPage, DraftsPage, KnowledgePage, PeoplePage, UpdatesPage } from "./pages/ContextMisc.tsx";
export { ItemDetailPage, ItemsPage } from "./pages/Items.tsx";
export { ProjectDetailPage, ProjectsPage } from "./pages/Projects.tsx";
export { TodayPage } from "./pages/Today.tsx";

/**
 * 宿主壳层（Avatar Web 控制台）挂载工作上下文页面时的 React Context 桥接器：
 * 透传 Meta / Live / Toast，避免跨包模块拥有各自独立的 Context 实例或重复渲染 Toast 容器。
 */
export function ContextWebBridge({
  meta,
  live,
  onToast,
  children,
}: {
  meta: Meta;
  live: LiveState;
  onToast?: (kind: ToastKind, message: string, action?: Toast["action"]) => void;
  children: ReactNode;
}) {
  const inner = createElement(MetaProvider, { value: meta }, createElement(LiveProvider, { value: live }, children));
  return onToast
    ? createElement(ToastBridgeProvider, { onPush: onToast, children: inner })
    : createElement(ToastProvider, { children: inner });
}
