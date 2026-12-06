import type { CSSProperties } from "react";

export type IconName =
  | "sun"
  | "layers"
  | "check-square"
  | "book"
  | "activity"
  | "users"
  | "messages"
  | "pen"
  | "clock"
  | "heart"
  | "coins"
  | "sliders"
  | "shield-check"
  | "refresh"
  | "external"
  | "search"
  | "x"
  | "menu"
  | "check"
  | "check-circle"
  | "alert"
  | "info"
  | "help"
  | "chevron-right"
  | "chevron-down"
  | "calendar"
  | "bot"
  | "monitor"
  | "moon"
  | "inbox"
  | "slash"
  | "undo"
  | "trash"
  | "file-text"
  | "volume-x"
  | "volume-2"
  | "git-branch"
  | "send"
  | "arrow-right";

export function Icon({
  name,
  size = 15,
  className = "",
  style,
}: {
  name: IconName;
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ? `icon ${className}` : "icon"}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      {renderPaths(name)}
    </svg>
  );
}

function renderPaths(name: IconName) {
  switch (name) {
    case "sun":
      return (
        <>
          <circle cx="8" cy="8" r="2.75" />
          <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06" />
        </>
      );
    case "layers":
      return (
        <>
          <path d="M8 2.1L13.8 5.2L8 8.3L2.2 5.2Z" />
          <path d="M2.2 8.2L8 11.3L13.8 8.2" />
          <path d="M2.2 11.1L8 14.2L13.8 11.1" />
        </>
      );
    case "check-square":
      return (
        <>
          <path d="M5.6 8.1l1.8 1.8 3.6-3.8" />
          <path d="M13.5 8.2V12.2A1.5 1.5 0 0 1 12 13.7H3.8a1.5 1.5 0 0 1-1.5-1.5V3.8a1.5 1.5 0 0 1 1.5-1.5H10" />
        </>
      );
    case "book":
      return (
        <>
          <path d="M2 3.4h4.1A1.9 1.9 0 0 1 8 5.3v8.2a1.4 1.4 0 0 0-1.4-1.3H2Z" />
          <path d="M14 3.4H9.9A1.9 1.9 0 0 0 8 5.3v8.2a1.4 1.4 0 0 1 1.4-1.3H14Z" />
        </>
      );
    case "activity":
      return <path d="M1.5 8.5h2.4l1.7-4.8L8.2 12.5l2-5.8 1.5 1.8h2.8" />;
    case "users":
      return (
        <>
          <circle cx="6" cy="5.2" r="2.2" />
          <path d="M2 13.3a4 4 0 0 1 8 0" />
          <path d="M10.7 3.3a2 2 0 0 1 0 3.8" />
          <path d="M11.8 9.6a3.1 3.1 0 0 1 2.2 3.7" />
        </>
      );
    case "messages":
      return (
        <path d="M2.6 3.2h10.8a1.1 1.1 0 0 1 1.1 1.1v6a1.1 1.1 0 0 1-1.1 1.1H6.6L3.4 13.8v-2.4h-.8a1.1 1.1 0 0 1-1.1-1.1v-6a1.1 1.1 0 0 1 1.1-1.1z" />
      );
    case "pen":
      return (
        <>
          <path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L5.5 12.7l-3 .8.8-3z" />
          <path d="M9.7 4.1l2.2 2.2" />
        </>
      );
    case "clock":
      return (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="M8 4.8V8l2.2 1.3" />
        </>
      );
    case "heart":
      return <path d="M8 13.4s-5.4-3.3-5.4-6.8A3.1 3.1 0 0 1 8 4.5a3.1 3.1 0 0 1 5.4 2.1c0 3.5-5.4 6.8-5.4 6.8z" />;
    case "coins":
      return (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="M8 4.2v7.6" />
          <path d="M10 5.7c0-.8-.9-1.3-2-1.3s-2 .5-2 1.3.9 1.2 2 1.4 2 .6 2 1.4-.9 1.4-2 1.4-2-.5-2-1.3" />
        </>
      );
    case "sliders":
      return (
        <>
          <path d="M2.2 4.2h2.3M7.5 4.2h6.3M2.2 8h6.3M11.5 8h2.3M2.2 11.8h3.5M8.7 11.8h5.1" />
          <circle cx="6" cy="4.2" r="1.4" />
          <circle cx="10" cy="8" r="1.4" />
          <circle cx="7.2" cy="11.8" r="1.4" />
        </>
      );
    case "shield-check":
      return (
        <>
          <path d="M8 1.9l4.9 1.9v4c0 3.1-2 5.4-4.9 6.3-2.9-.9-4.9-3.2-4.9-6.3v-4z" />
          <path d="M5.7 8l1.6 1.6 3.2-3.3" />
        </>
      );
    case "refresh":
      return (
        <>
          <path d="M13.2 6A5.4 5.4 0 0 0 3.6 4.8L2.5 6" />
          <path d="M2.5 2.7V6h3.3" />
          <path d="M2.8 10a5.4 5.4 0 0 0 9.6 1.2l1.1-1.2" />
          <path d="M13.5 13.3V10h-3.3" />
        </>
      );
    case "external":
      return (
        <>
          <path d="M9.6 2.5h3.9v3.9" />
          <path d="M13.5 2.5L7.6 8.4" />
          <path d="M11.5 9.2v3.3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3.3" />
        </>
      );
    case "search":
      return (
        <>
          <circle cx="7.1" cy="7.1" r="4.3" />
          <path d="M10.3 10.3l3.3 3.3" />
        </>
      );
    case "x":
      return <path d="M4 4l8 8M12 4l-8 8" />;
    case "menu":
      return <path d="M2.5 4.4h11M2.5 8h11M2.5 11.6h11" />;
    case "check":
      return <path d="M3.2 8.4l3 3.1 6.6-6.8" />;
    case "check-circle":
      return (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="M5.4 8.2l1.8 1.8 3.6-3.8" />
        </>
      );
    case "alert":
      return (
        <>
          <path d="M8 2.2L14 13H2z" />
          <path d="M8 6.3v2.9" />
          <path d="M8 11.2h.01" />
        </>
      );
    case "info":
      return (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="M8 7.5v3.4" />
          <path d="M8 5.2h.01" />
        </>
      );
    case "help":
      return (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="M6.2 6.2a1.9 1.9 0 0 1 3.5.9c0 1.2-1.7 1.4-1.7 2.4" />
          <path d="M8 11.5h.01" />
        </>
      );
    case "chevron-right":
      return <path d="M6 3.8L10.2 8 6 12.2" />;
    case "chevron-down":
      return <path d="M3.8 6L8 10.2 12.2 6" />;
    case "calendar":
      return (
        <>
          <rect x="2.4" y="3.4" width="11.2" height="10.4" rx="1.5" />
          <path d="M5.4 2v2.4M10.6 2v2.4M2.4 6.8h11.2" />
        </>
      );
    case "bot":
      return (
        <>
          <rect x="2.8" y="4.5" width="10.4" height="8" rx="2" />
          <path d="M8 2.1v2.4M6 8.2v.6M10 8.2v.6M6 10.7h4" />
        </>
      );
    case "monitor":
      return (
        <>
          <rect x="2" y="2.8" width="12" height="8.2" rx="1.3" />
          <path d="M5.4 13.5h5.2M8 11v2.5" />
        </>
      );
    case "moon":
      return <path d="M12.7 9.8A4.9 4.9 0 0 1 6.2 3.3a5.1 5.1 0 1 0 6.5 6.5z" />;
    case "inbox":
      return (
        <>
          <path d="M2.3 9.4h3.3l1.2 1.7h2.4l1.2-1.7h3.3" />
          <path d="M3.5 3.4h9l1.3 6v3.4a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V9.4z" />
        </>
      );
    case "slash":
      return (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="M4.1 4.1l7.8 7.8" />
        </>
      );
    case "undo":
      return (
        <>
          <path d="M3.8 6.4h6a3.4 3.4 0 1 1 0 6.8H6.8" />
          <path d="M6.3 3.9L3.8 6.4l2.5 2.5" />
        </>
      );
    case "trash":
      return (
        <>
          <path d="M2.8 4.4h10.4" />
          <path d="M6 4.4V3a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.4" />
          <path d="M4.2 4.4l.6 8.4a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.6-8.4" />
        </>
      );
    case "file-text":
      return (
        <>
          <path d="M4 2.2h5.4l3.4 3.4v7.4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z" />
          <path d="M9.4 2.2v3.4h3.4M5.4 8.2h5.2M5.4 10.7h3.6" />
        </>
      );
    case "volume-x":
      return (
        <>
          <path d="M2.5 6.3h2.2l3.1-2.5v8.4L4.7 9.7H2.5z" />
          <path d="M10.8 6.2l3 3.6M13.8 6.2l-3 3.6" />
        </>
      );
    case "volume-2":
      return (
        <>
          <path d="M2.5 6.3h2.2l3.1-2.5v8.4L4.7 9.7H2.5z" />
          <path d="M10.6 5.8a3.1 3.1 0 0 1 0 4.4" />
          <path d="M12.5 4.2a5.4 5.4 0 0 1 0 7.6" />
        </>
      );
    case "git-branch":
      return (
        <>
          <circle cx="4.5" cy="4" r="1.5" />
          <circle cx="4.5" cy="12" r="1.5" />
          <circle cx="11.5" cy="5.5" r="1.5" />
          <path d="M4.5 5.5v5M11.5 7a4 4 0 0 1-4 4H6" />
        </>
      );
    case "send":
      return (
        <>
          <path d="M13.8 2.2L7.3 8.7" />
          <path d="M13.8 2.2l-4 11.6-2.5-5.1-5.1-2.5z" />
        </>
      );
    case "arrow-right":
      return <path d="M3 8h10M9 4l4 4-4 4" />;
  }
}

export function BrandMark({
  variant = "context",
  size = "sm",
}: {
  variant?: "context" | "avatar";
  size?: "sm" | "lg";
}) {
  const px = size === "lg" ? 22 : 16;
  return (
    <span className={`brand-mark ${size === "lg" ? "brand-mark-lg" : ""}`} aria-hidden="true">
      <svg width={px} height={px} viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
        {variant === "context" ? (
          <>
            <rect x="3" y="3" width="14" height="14" rx="4" stroke="currentColor" strokeWidth="1.6" opacity="0.92" />
            <path d="M10 6.2L13.8 10L10 13.8L6.2 10Z" fill="currentColor" />
            <circle cx="10" cy="10" r="1.4" fill="var(--brand-mark-dot, #2e4cd9)" />
          </>
        ) : (
          <>
            <path d="M10 3.2L15.8 15.6H12.9L11.6 12.6H8.4L7.1 15.6H4.2L10 3.2Z" fill="currentColor" />
            <circle cx="10" cy="9.4" r="1.35" fill="var(--brand-mark-dot, #2e4cd9)" />
          </>
        )}
      </svg>
    </span>
  );
}
