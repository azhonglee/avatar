import { createContext, useContext, useEffect, useState } from "react";
import type { ServerEvent } from "../api/types.ts";
import { invalidate } from "./query.ts";

/** 一条实时事件影响哪些资源（标签与 useQuery 的 tags 对应）。 */
export function eventTags(e: ServerEvent): string[] | "all" {
  switch (e.type) {
    case "work":
      switch (e.kind) {
        case "dispatch":
          return ["context", "usage"];
        case "effect":
          // 飞书写入：工作上下文草稿为 ctx-draft:<id>；引导测试卡为 card:setup:<nonce> / setup:<nonce>
          if (e.ref.startsWith("card:setup:") || e.ref.startsWith("setup:")) return ["setup", "health"];
          return e.ref.startsWith("ctx-") || e.ref.startsWith("context:") ? ["context", "health"] : ["health"];
        case "context":
          return ["context", "setup"];
        case "delivery":
          return ["context", "health"];
        case "job":
          return ["jobs", "health"];
        case "event":
          return ["health"];
        default:
          return ["health"];
      }
    case "command":
      if (e.name.startsWith("setup.")) return ["setup", "audit"];
      if (e.name.startsWith("context.") || e.name.startsWith("kb.")) return ["context", "audit"];
      return ["audit"];
    case "refresh":
      return "all";
    default:
      return [];
  }
}

export type LiveState = "connecting" | "open" | "reconnecting" | "off";

const LiveContext = createContext<LiveState>("off");
export const LiveProvider = LiveContext.Provider;
export function useLiveState(): LiveState {
  return useContext(LiveContext);
}

/**
 * 订阅 /api/events：按事件 invalidate 受影响的资源。断线后自动重连，重连成功时整体刷新一次（补上断线期间的变化）。
 */
export function useServerEvents(
  enabled: boolean,
  o: { url?: string; retryMs?: number; onEvent?: (e: ServerEvent) => void; onReconnect?: () => void } = {},
): LiveState {
  const [state, setState] = useState<LiveState>(enabled ? "connecting" : "off");
  const url = o.url ?? "/api/events";
  const retryMs = o.retryMs ?? 5000;
  const onEvent = o.onEvent;
  const onReconnect = o.onReconnect;
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      setState("off");
      return;
    }
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hadError = false;
    let closed = false;
    const connect = () => {
      es = new EventSource(url);
      es.onopen = () => {
        setState("open");
        if (hadError) {
          invalidate("all");
          onReconnect?.();
        }
        hadError = false;
      };
      es.onmessage = (m) => {
        let e: ServerEvent;
        try {
          e = JSON.parse(m.data) as ServerEvent;
        } catch {
          return;
        }
        onEvent?.(e);
        invalidate(eventTags(e));
      };
      es.onerror = () => {
        hadError = true;
        setState("reconnecting");
        // 浏览器会自动重连；如果已经彻底关闭（例如 401），我们自己隔一段时间再试
        if (es && es.readyState === 2 && !closed) {
          es.close();
          timer = setTimeout(connect, retryMs);
        }
      };
    };
    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      es?.close();
    };
  }, [enabled, url, retryMs, onEvent, onReconnect]);
  return state;
}
