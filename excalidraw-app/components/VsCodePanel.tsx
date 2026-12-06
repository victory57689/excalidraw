import { useEffect, useRef, useState } from "react";

import clsx from "clsx";

import { Button } from "@excalidraw/excalidraw/components/Button";
import {
  CloseIcon,
  RetryIcon,
  codeIcon,
} from "@excalidraw/excalidraw/components/icons";

import "./VsCodePanel.scss";

// The sandbox preview link is fetched from /api/sandbox (Vercel serverless
// function) because it expires after 1 hour and the OpenLabs token must stay
// server-side. For local development, set VITE_SANDBOX_PREVIEW_URL in
// .env.development.local to point at an already-running sandbox directly.
const SANDBOX_API = "/api/sandbox";

// iframe 嵌入白名单: 只嵌入这些域名(及其子域)的预览链接, 与 api/sandbox.ts
// 的 SANDBOX_PREVIEW_ALLOWED_HOSTS 对应; 本地可用
// VITE_SANDBOX_ALLOWED_HOSTS 覆盖(逗号分隔的域名后缀)。
const DEFAULT_ALLOWED_PREVIEW_HOSTS = ["daytonaproxy01.net"];

const isAllowedPreviewUrl = (rawUrl: string): boolean => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") {
    return false;
  }
  const fromEnv = import.meta.env.VITE_SANDBOX_ALLOWED_HOSTS as
    | string
    | undefined;
  const hosts = fromEnv?.trim()
    ? fromEnv
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean)
    : DEFAULT_ALLOWED_PREVIEW_HOSTS;
  const host = url.hostname.toLowerCase();
  return hosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
};

const MIN_PANEL_WIDTH = 320;
const DEFAULT_PANEL_WIDTH = 520;
const INSTALLING_RETRY_DELAY_MS = 20_000;
const MAX_AUTO_RETRIES = 3;

type SandboxStatus = "loading" | "ready" | "error";

export const VsCodeToggleButton = ({
  isOpen,
  onToggle,
}: {
  isOpen: boolean;
  onToggle: () => void;
}) => (
  <Button
    type="button"
    className={clsx("vscode-toggle-button", { active: isOpen })}
    onSelect={onToggle}
    title="VS Code"
    aria-label="Toggle VS Code panel"
    aria-pressed={isOpen}
  >
    {codeIcon}
  </Button>
);

export const VsCodePanel = ({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  // mount the panel lazily on first open, then keep it mounted while the
  // panel is closed so the editor session is preserved
  const [hasOpened, setHasOpened] = useState(isOpen);

  const [status, setStatus] = useState<SandboxStatus>("loading");
  const [statusText, setStatusText] = useState("");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (isOpen) {
      setHasOpened(true);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!hasOpened) {
      return;
    }

    const devUrl = import.meta.env.VITE_SANDBOX_PREVIEW_URL;
    if (devUrl) {
      if (!isAllowedPreviewUrl(devUrl)) {
        setStatus("error");
        setStatusText("VITE_SANDBOX_PREVIEW_URL 的域名不在嵌入白名单内");
        return;
      }
      setPreviewUrl(devUrl);
      setStatus("ready");
      return;
    }

    let cancelled = false;
    let retryTimer: number | undefined;
    // per AGENTS.md, derive timer functions from the mounted node
    const ownerWindow = panelRef.current?.ownerDocument.defaultView;

    const load = async (attempt: number) => {
      setStatus("loading");
      setStatusText("Starting sandbox…");
      try {
        const res = await fetch(SANDBOX_API, { cache: "no-store" });
        const data = (await res.json().catch(() => ({}))) as {
          url?: string;
          message?: string;
          error?: string;
        };
        if (cancelled) {
          return;
        }
        if (res.ok && data.url) {
          if (!isAllowedPreviewUrl(data.url)) {
            throw new Error("沙箱预览链接域名不在嵌入白名单内, 已阻止嵌入");
          }
          setPreviewUrl(data.url);
          setStatus("ready");
          return;
        }
        if (
          res.status === 503 &&
          data.error === "installing" &&
          attempt < MAX_AUTO_RETRIES &&
          ownerWindow
        ) {
          setStatusText(data.message ?? "Installing code-server…");
          retryTimer = ownerWindow.setTimeout(
            () => load(attempt + 1),
            INSTALLING_RETRY_DELAY_MS,
          );
          return;
        }
        if (res.ok && !data.url) {
          throw new Error(
            "The API did not return a preview URL (in local dev, set VITE_SANDBOX_PREVIEW_URL in .env.development.local at the repo root)",
          );
        }
        throw new Error(data.message ?? `HTTP ${res.status}`);
      } catch (error) {
        if (cancelled) {
          return;
        }
        setStatus("error");
        setStatusText(error instanceof Error ? error.message : String(error));
      }
    };

    load(0);

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) {
        ownerWindow?.clearTimeout(retryTimer);
      }
    };
  }, [hasOpened, reloadKey]);

  if (!hasOpened) {
    return null;
  }

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const panel = panelRef.current;
    const ownerWindow = panel?.ownerDocument.defaultView;
    if (!panel || !ownerWindow) {
      return;
    }
    event.preventDefault();

    const startX = event.clientX;
    const startWidth = panel.getBoundingClientRect().width;
    setIsResizing(true);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const maxWidth = Math.max(ownerWindow.innerWidth - 100, MIN_PANEL_WIDTH);
      setWidth(
        Math.min(
          Math.max(startWidth + startX - moveEvent.clientX, MIN_PANEL_WIDTH),
          maxWidth,
        ),
      );
    };
    const onPointerUp = () => {
      setIsResizing(false);
      ownerWindow.removeEventListener("pointermove", onPointerMove);
      ownerWindow.removeEventListener("pointerup", onPointerUp);
    };

    ownerWindow.addEventListener("pointermove", onPointerMove);
    ownerWindow.addEventListener("pointerup", onPointerUp);
  };

  const reload = () => setReloadKey((key) => key + 1);

  return (
    <div
      ref={panelRef}
      className={clsx("vscode-panel", {
        "vscode-panel--open": isOpen,
        "vscode-panel--resizing": isResizing,
      })}
      style={{ width }}
      role="complementary"
      aria-label="VS Code"
    >
      <div
        className="vscode-panel__resize-handle"
        onPointerDown={startResize}
      />
      <div className="vscode-panel__header">
        <span className="vscode-panel__title">
          {codeIcon}
          <span>VS Code Sandbox</span>
        </span>
        <div className="vscode-panel__actions">
          <Button
            type="button"
            className="vscode-panel__action"
            onSelect={reload}
            title="Get a fresh preview link"
            aria-label="Reload VS Code sandbox"
          >
            {RetryIcon}
          </Button>
          <Button
            type="button"
            className="vscode-panel__action"
            onSelect={onClose}
            title="Close VS Code"
            aria-label="Close VS Code panel"
          >
            {CloseIcon}
          </Button>
        </div>
      </div>
      {status === "ready" && previewUrl ? (
        <iframe
          className="vscode-panel__iframe"
          src={previewUrl}
          title="VS Code Sandbox"
          sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox"
          allow="cross-origin-isolated; clipboard-write"
        />
      ) : (
        <div className="vscode-panel__status">
          {status === "loading" ? (
            <p>{statusText}</p>
          ) : (
            <>
              <p>Failed to load the sandbox: {statusText}</p>
              <Button type="button" onSelect={reload}>
                Retry
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
