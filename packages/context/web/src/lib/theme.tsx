import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../components/icons.tsx";

export type ThemeMode = "system" | "light" | "dark";

const STORAGE_KEY = "ctx-theme";

function normalizeTheme(v: string | null | undefined): ThemeMode {
  return v === "light" || v === "dark" || v === "system" ? v : "system";
}

function readStoredTheme(): ThemeMode {
  try {
    return normalizeTheme(window.localStorage?.getItem(STORAGE_KEY));
  } catch {
    // 忽略无存储权限环境
    return "system";
  }
}

function applyTheme(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  if (mode === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.dataset.theme = mode;
  }
}

/** 启动前同步应用持久化的外观主题，避免首帧闪烁。 */
export function initTheme(): ThemeMode {
  const mode = readStoredTheme();
  applyTheme(mode);
  return mode;
}

const OPTIONS: { value: ThemeMode; label: string; icon: IconName }[] = [
  { value: "system", label: "跟随系统", icon: "monitor" },
  { value: "light", label: "浅色模式", icon: "sun" },
  { value: "dark", label: "深色模式", icon: "moon" },
];

export function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>(() => readStoredTheme());
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    applyTheme(mode);
  }, [mode]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === STORAGE_KEY) {
        const next = e.key === null ? readStoredTheme() : normalizeTheme(e.newValue);
        setMode(next);
        applyTheme(next);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const select = (next: ThemeMode) => {
    setMode(next);
    applyTheme(next);
    try {
      window.localStorage?.setItem(STORAGE_KEY, next);
    } catch {
      // 忽略无存储权限环境
    }
  };

  return (
    <div className="theme-toggle" role="radiogroup" aria-label="外观主题">
      {OPTIONS.map((opt, idx) => (
        <button
          key={opt.value}
          ref={(el) => {
            btnRefs.current[idx] = el;
          }}
          type="button"
          role="radio"
          aria-checked={mode === opt.value}
          tabIndex={mode === opt.value ? 0 : -1}
          aria-label={opt.label}
          title={opt.label}
          className={`theme-btn ${mode === opt.value ? "theme-btn-active" : ""}`}
          onClick={() => select(opt.value)}
          onKeyDown={(e) => {
            let nextIdx = -1;
            if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % OPTIONS.length;
            else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx + OPTIONS.length - 1) % OPTIONS.length;
            else if (e.key === "Home") nextIdx = 0;
            else if (e.key === "End") nextIdx = OPTIONS.length - 1;
            if (nextIdx >= 0) {
              e.preventDefault();
              select(OPTIONS[nextIdx].value);
              btnRefs.current[nextIdx]?.focus();
            }
          }}
        >
          <Icon name={opt.icon} size={13} />
        </button>
      ))}
    </div>
  );
}
