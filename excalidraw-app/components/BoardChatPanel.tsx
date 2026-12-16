import clsx from "clsx";
import { useCallback, useEffect, useRef, useState } from "react";

import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { FONT_FAMILY, ROUNDNESS } from "@excalidraw/common";
import { pointFrom } from "@excalidraw/math";
import { Button } from "@excalidraw/excalidraw/components/Button";
import {
  ArrowRightIcon,
  CloseIcon,
  messageCircleIcon,
} from "@excalidraw/excalidraw/components/icons";

import type { ExcalidrawElementSkeleton } from "@excalidraw/element";
import type {
  ExcalidrawElement,
  ExcalidrawTextElement,
  FontFamilyValues,
} from "@excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import "./BoardChatPanel.scss";

export const MCP_ELEMENT_PREFIX = "mcp_";

const BOARD_API = "/api/board";
const CHAT_API = "/api/chat";
const POLL_INTERVAL_MS = 2000;
const PASSWORD_STORAGE_KEY = "excalidraw:board-chat-password";
const MIN_PANEL_WIDTH = 300;
const DEFAULT_PANEL_WIDTH = 380;

type BoardItemType =
  | "heading"
  | "text"
  | "list"
  | "note"
  | "box"
  | "code"
  | "arrow";

export type BoardItem = {
  id: string;
  type: BoardItemType;
  text?: string;
  from?: string;
  to?: string;
  label?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fontSize?: number;
  fontFamily?: number;
  lineHeight?: number;
  textAlign?: "left" | "center";
  verticalAlign?: "top" | "middle";
  strokeColor?: string;
  backgroundColor?: string;
  points?: [number, number][];
};

export type BoardSnapshot = {
  boardId: string;
  version: number;
  mode: string;
  width: number;
  updatedAt: string;
  items: BoardItem[];
};

export type ToolCallRecord = {
  name: string;
  ok: boolean;
  arguments: Record<string, unknown>;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolsCalled?: ToolCallRecord[];
  isError?: boolean;
};

export type SyncStatus = "waiting" | "syncing" | "ready" | "error";

const toFontFamily = (value?: number): FontFamilyValues =>
  (value ?? FONT_FAMILY.Excalifont) as FontFamilyValues;

const toLineHeight = (value?: number): ExcalidrawTextElement["lineHeight"] =>
  (value ?? 1.25) as ExcalidrawTextElement["lineHeight"];

const formatItemText = (item: BoardItem): string => {
  const text = item.text ?? "";
  if (item.type !== "list") {
    return text;
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `• ${line}`)
    .join("\n");
};

export const isMcpElementId = (id: string): boolean =>
  id.startsWith(MCP_ELEMENT_PREFIX);

export const boardItemsToSkeletons = (
  items: readonly BoardItem[],
): ExcalidrawElementSkeleton[] => {
  const skeletons: ExcalidrawElementSkeleton[] = [];

  for (const item of items) {
    if (
      item.x === undefined ||
      item.y === undefined ||
      item.width === undefined ||
      item.height === undefined
    ) {
      continue;
    }
    const id = `${MCP_ELEMENT_PREFIX}${item.id}`;
    const fontSize = item.fontSize ?? 20;
    const fontFamily = toFontFamily(item.fontFamily);
    const strokeColor = item.strokeColor ?? "#1e1e1e";

    if (
      item.type === "heading" ||
      item.type === "text" ||
      item.type === "list"
    ) {
      skeletons.push({
        id,
        type: "text",
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        text: formatItemText(item),
        fontSize,
        fontFamily,
        lineHeight: toLineHeight(item.lineHeight),
        textAlign: item.textAlign ?? "left",
        verticalAlign: item.verticalAlign ?? "top",
        strokeColor,
      });
    } else if (item.type === "arrow") {
      skeletons.push({
        id,
        type: "arrow",
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        points: (
          item.points ?? [
            [0, 0],
            [item.width, item.height],
          ]
        ).map(([px, py]) => pointFrom(px, py)),
        strokeColor,
        endArrowhead: "arrow",
        ...(item.from
          ? { start: { id: `${MCP_ELEMENT_PREFIX}${item.from}` } }
          : null),
        ...(item.to
          ? { end: { id: `${MCP_ELEMENT_PREFIX}${item.to}` } }
          : null),
        ...(item.label
          ? {
              label: {
                text: item.label,
                fontSize: 16,
                fontFamily: FONT_FAMILY.Excalifont,
                strokeColor,
              },
            }
          : null),
      });
    } else {
      skeletons.push({
        id,
        type: "rectangle",
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        backgroundColor: item.backgroundColor ?? "transparent",
        strokeColor,
        fillStyle: "solid",
        roundness: { type: ROUNDNESS.ADAPTIVE_RADIUS },
        label: {
          text: formatItemText(item),
          fontSize,
          fontFamily,
          textAlign: item.textAlign ?? "center",
          verticalAlign: item.verticalAlign ?? "middle",
          strokeColor,
        },
      });
    }
  }

  return skeletons;
};

export const boardItemsToElements = (
  items: readonly BoardItem[],
): ExcalidrawElement[] => {
  const converted = convertToExcalidrawElements(boardItemsToSkeletons(items), {
    regenerateIds: false,
  });
  const stableLabelId = (containerId: string) => `${containerId}__label`;

  return converted.map((el) => {
    if (
      el.type === "text" &&
      el.containerId &&
      isMcpElementId(el.containerId)
    ) {
      return { ...el, id: stableLabelId(el.containerId) };
    }
    if ("boundElements" in el && el.boundElements?.length) {
      return {
        ...el,
        boundElements: el.boundElements.map((bound) =>
          bound.type === "text" && isMcpElementId(el.id)
            ? { ...bound, id: stableLabelId(el.id) }
            : bound,
        ),
      };
    }
    return el;
  });
};

const isSameMcpElement = (
  prev: ExcalidrawElement,
  next: ExcalidrawElement,
): boolean => {
  if (
    prev.type !== next.type ||
    prev.x !== next.x ||
    prev.y !== next.y ||
    prev.width !== next.width ||
    prev.height !== next.height ||
    prev.strokeColor !== next.strokeColor ||
    prev.backgroundColor !== next.backgroundColor ||
    prev.isDeleted !== next.isDeleted
  ) {
    return false;
  }
  if (prev.type === "text" && next.type === "text") {
    return (
      prev.text === next.text &&
      prev.fontSize === next.fontSize &&
      prev.fontFamily === next.fontFamily &&
      prev.textAlign === next.textAlign &&
      prev.verticalAlign === next.verticalAlign &&
      prev.containerId === next.containerId
    );
  }
  if (prev.type === "arrow" && next.type === "arrow") {
    return (
      prev.startBinding?.elementId === next.startBinding?.elementId &&
      prev.endBinding?.elementId === next.endBinding?.elementId &&
      JSON.stringify(prev.points) === JSON.stringify(next.points)
    );
  }
  return true;
};

export const mergeBoardElements = <T extends ExcalidrawElement>(
  currentElements: readonly T[],
  nextMcpElements: readonly ExcalidrawElement[],
): ExcalidrawElement[] => {
  const prevById = new Map(currentElements.map((el) => [el.id, el]));
  const resolvedById = new Map<string, ExcalidrawElement>();

  for (const nextEl of nextMcpElements) {
    const prev = prevById.get(nextEl.id);
    if (prev && isSameMcpElement(prev, nextEl)) {
      resolvedById.set(nextEl.id, prev);
    } else {
      resolvedById.set(
        nextEl.id,
        prev
          ? {
              ...nextEl,
              version: prev.version + 1,
              updated: Date.now(),
              index: prev.index,
            }
          : nextEl,
      );
    }
  }

  const merged: ExcalidrawElement[] = [];
  const emitted = new Set<string>();

  for (const el of currentElements) {
    if (!isMcpElementId(el.id)) {
      merged.push(el);
      continue;
    }
    const replacement = resolvedById.get(el.id);
    if (replacement && !emitted.has(el.id)) {
      merged.push(replacement);
      emitted.add(el.id);
    }
  }

  for (const el of nextMcpElements) {
    if (!emitted.has(el.id)) {
      merged.push(resolvedById.get(el.id) ?? el);
      emitted.add(el.id);
    }
  }

  return merged;
};

const readSavedPassword = (): string => {
  try {
    return window.sessionStorage.getItem(PASSWORD_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
};

export const useBoardSync = ({
  excalidrawAPI,
  isSceneReady,
  ownerDocument,
  boardId = "main",
}: {
  excalidrawAPI: ExcalidrawImperativeAPI | null;
  isSceneReady: boolean;
  ownerDocument?: Document;
  boardId?: string;
}) => {
  const [status, setStatus] = useState<SyncStatus>("waiting");
  const [version, setVersion] = useState(0);
  const lastVersionRef = useRef<number | null>(null);
  const lastSnapshotRef = useRef<BoardSnapshot | null>(null);
  const hadMcpItemsRef = useRef(false);

  const applySnapshot = useCallback(
    (snapshot: BoardSnapshot, force = false) => {
      if (!excalidrawAPI || !isSceneReady) {
        return;
      }
      if (!force && snapshot.version === lastVersionRef.current) {
        return;
      }

      const current = excalidrawAPI.getSceneElementsIncludingDeleted();
      const converted = boardItemsToElements(snapshot.items);
      const merged = mergeBoardElements(current, converted);
      const changed =
        merged.length !== current.length ||
        merged.some((el, index) => el !== current[index]);

      if (changed) {
        excalidrawAPI.updateScene({
          elements: merged,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
      }

      if (!hadMcpItemsRef.current && converted.length > 0) {
        hadMcpItemsRef.current = true;
        // 仅在首次出现 MCP 图元时适配视口，且绝不传空数组（避免 3000% 缩放坑）
        excalidrawAPI.setViewport({
          target: converted,
          fit: "scale-down",
          animation: true,
        });
      }

      lastVersionRef.current = snapshot.version;
      setVersion(snapshot.version);
    },
    [excalidrawAPI, isSceneReady],
  );

  useEffect(() => {
    if (!excalidrawAPI || !isSceneReady) {
      setStatus("waiting");
      return;
    }

    const ownerWindow = ownerDocument?.defaultView;
    if (!ownerWindow) {
      return;
    }

    let cancelled = false;
    let timer: number | undefined;

    const poll = async () => {
      setStatus((prev) => (prev === "ready" ? prev : "syncing"));
      try {
        const res = await ownerWindow.fetch(
          `${BOARD_API}?boardId=${encodeURIComponent(boardId)}`,
          { cache: "no-store" },
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const snapshot = (await res.json()) as BoardSnapshot;
        if (cancelled) {
          return;
        }
        lastSnapshotRef.current = snapshot;
        applySnapshot(snapshot);
        setStatus("ready");
      } catch {
        if (!cancelled) {
          setStatus("error");
        }
      }
      if (!cancelled) {
        timer = ownerWindow.setTimeout(poll, POLL_INTERVAL_MS);
      }
    };

    poll();

    return () => {
      cancelled = true;
      if (timer !== undefined) {
        ownerWindow.clearTimeout(timer);
      }
    };
  }, [excalidrawAPI, isSceneReady, ownerDocument, boardId, applySnapshot]);

  useEffect(() => {
    const fonts = ownerDocument?.fonts;
    if (!fonts) {
      return;
    }
    // 字体异步加载完成后用真实字体度量重算文本尺寸，避免文字被裁剪
    const remeasure = () => {
      if (lastSnapshotRef.current) {
        applySnapshot(lastSnapshotRef.current, true);
      }
    };
    fonts.addEventListener("loadingdone", remeasure);
    void fonts.ready.then(remeasure);
    return () => {
      fonts.removeEventListener("loadingdone", remeasure);
    };
  }, [ownerDocument, applySnapshot]);

  return { status, version };
};

export const BoardChatToggleButton = ({
  isOpen,
  onToggle,
}: {
  isOpen: boolean;
  onToggle: () => void;
}) => (
  <Button
    type="button"
    className={clsx("board-chat-toggle-button", { active: isOpen })}
    onSelect={onToggle}
    title="Board Agent 聊天"
    aria-label="Toggle Board Agent chat"
    aria-pressed={isOpen}
  >
    {messageCircleIcon}
  </Button>
);

export const BoardChatPanel = ({
  isOpen,
  onClose,
  excalidrawAPI,
  isSceneReady,
  boardId = "main",
}: {
  isOpen: boolean;
  onClose: () => void;
  excalidrawAPI: ExcalidrawImperativeAPI | null;
  isSceneReady: boolean;
  boardId?: string;
}) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [ownerDocument, setOwnerDocument] = useState<Document | undefined>();
  const [hasOpened, setHasOpened] = useState(isOpen);
  const [width, setWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [isResizing, setIsResizing] = useState(false);

  const [password, setPassword] = useState(readSavedPassword);
  const [passwordDraft, setPasswordDraft] = useState("");
  const [authError, setAuthError] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isSending, setIsSending] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const { status: syncStatus, version } = useBoardSync({
    excalidrawAPI,
    isSceneReady,
    ownerDocument,
    boardId,
  });

  useEffect(() => {
    if (isOpen) {
      setHasOpened(true);
    }
  }, [isOpen]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  }, [messages, isSending]);

  if (!hasOpened) {
    return null;
  }

  const savePassword = () => {
    const next = passwordDraft.trim();
    if (!next) {
      return;
    }
    try {
      window.sessionStorage.setItem(PASSWORD_STORAGE_KEY, next);
    } catch {
      // sessionStorage 不可用时仅保存在内存中
    }
    setPassword(next);
    setPasswordDraft("");
    setAuthError("");
  };

  const sendMessage = async () => {
    const content = input.trim();
    if (!content || isSending || !password) {
      return;
    }
    const userMessage: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      content,
    };
    const history = [...messages, userMessage];
    setMessages(history);
    setInput("");
    setIsSending(true);

    const ownerWindow = panelRef.current?.ownerDocument.defaultView ?? window;
    try {
      const res = await ownerWindow.fetch(CHAT_API, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${password}`,
        },
        body: JSON.stringify({
          boardId,
          messages: history.slice(-20).map(({ role, content: text }) => ({
            role,
            content: text,
          })),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        reply?: string;
        toolsCalled?: ToolCallRecord[];
        message?: string;
      };

      if (res.status === 401) {
        try {
          ownerWindow.sessionStorage.removeItem(PASSWORD_STORAGE_KEY);
        } catch {
          // ignore
        }
        setPassword("");
        setAuthError("密码错误，请重新输入");
        setMessages((prev) => prev.filter((msg) => msg.id !== userMessage.id));
        return;
      }

      if (!res.ok || !data.reply) {
        throw new Error(data.message ?? `HTTP ${res.status}`);
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: "assistant",
          content: data.reply!,
          toolsCalled: data.toolsCalled ?? [],
        },
      ]);
    } catch (error) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e_${Date.now()}`,
          role: "assistant",
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        },
      ]);
    } finally {
      setIsSending(false);
    }
  };

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const ownerWindow = panelRef.current?.ownerDocument.defaultView;
    if (!ownerWindow) {
      return;
    }
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    setIsResizing(true);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const maxWidth = Math.max(ownerWindow.innerWidth - 100, MIN_PANEL_WIDTH);
      setWidth(
        Math.min(
          Math.max(startWidth + moveEvent.clientX - startX, MIN_PANEL_WIDTH),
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

  const syncLabel =
    syncStatus === "ready"
      ? `已同步 v${version}`
      : syncStatus === "error"
      ? "同步重试中"
      : "连接中…";

  return (
    <div
      ref={(node) => {
        panelRef.current = node;
        setOwnerDocument(node?.ownerDocument);
      }}
      className={clsx("board-chat-panel", {
        "board-chat-panel--open": isOpen,
        "board-chat-panel--resizing": isResizing,
      })}
      style={{ width }}
      role="complementary"
      aria-label="Board Agent"
    >
      <div
        className="board-chat-panel__resize-handle"
        onPointerDown={startResize}
      />
      <div className="board-chat-panel__header">
        <span className="board-chat-panel__title">
          {messageCircleIcon}
          <span>Board Agent</span>
          <span
            className={clsx("board-chat-panel__sync", {
              "board-chat-panel__sync--ready": syncStatus === "ready",
              "board-chat-panel__sync--error": syncStatus === "error",
            })}
            title={syncLabel}
          >
            {syncLabel}
          </span>
        </span>
        <Button
          type="button"
          className="board-chat-panel__action"
          onSelect={onClose}
          title="Close Board Agent"
          aria-label="Close Board Agent"
        >
          {CloseIcon}
        </Button>
      </div>

      {!password ? (
        <div className="board-chat-panel__auth">
          <p>输入聊天密码以使用白板 Agent（服务端需配置 CHAT_PASSWORD）。</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              savePassword();
            }}
          >
            <input
              type="password"
              value={passwordDraft}
              onChange={(event) => setPasswordDraft(event.target.value)}
              placeholder="CHAT_PASSWORD"
              aria-label="Chat password"
              autoComplete="off"
            />
            <Button
              type="submit"
              onSelect={savePassword}
              disabled={!passwordDraft.trim()}
            >
              确定
            </Button>
          </form>
          {authError ? (
            <p className="board-chat-panel__auth-error">{authError}</p>
          ) : null}
        </div>
      ) : (
        <>
          <div className="board-chat-panel__messages">
            {messages.length === 0 ? (
              <div className="board-chat-panel__empty">
                <p>让 Agent 帮你绘制白板或运行代码，例如：</p>
                <button
                  type="button"
                  onClick={() =>
                    setInput("写出 Agent 的三个部分并用流程图排版")
                  }
                >
                  写出 Agent 的三个部分并用流程图排版
                </button>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={clsx("board-chat-panel__message", {
                    "board-chat-panel__message--user": msg.role === "user",
                    "board-chat-panel__message--error": msg.isError,
                  })}
                >
                  <div className="board-chat-panel__message-role">
                    {msg.role === "user" ? "你" : "Agent"}
                  </div>
                  <div className="board-chat-panel__message-bubble">
                    {msg.content}
                  </div>
                  {msg.toolsCalled?.length ? (
                    <div className="board-chat-panel__tools">
                      {msg.toolsCalled.map((tool, index) => (
                        <span
                          key={`${msg.id}_${index}`}
                          className={clsx("board-chat-panel__tool", {
                            "board-chat-panel__tool--failed": !tool.ok,
                          })}
                        >
                          {tool.ok ? "✓" : "✗"} {tool.name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))
            )}
            {isSending ? (
              <div className="board-chat-panel__message">
                <div className="board-chat-panel__message-role">Agent</div>
                <div className="board-chat-panel__message-bubble board-chat-panel__message-bubble--pending">
                  正在思考并调用工具…
                </div>
              </div>
            ) : null}
            <div ref={messagesEndRef} />
          </div>

          <div className="board-chat-panel__composer">
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void sendMessage();
                }
              }}
              placeholder="输入指令，Enter 发送，Shift+Enter 换行"
              rows={2}
              disabled={isSending}
              aria-label="Chat message"
            />
            <Button
              type="button"
              className="board-chat-panel__send"
              onSelect={() => void sendMessage()}
              disabled={!input.trim() || isSending}
              title="发送"
              aria-label="发送"
            >
              {ArrowRightIcon}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};
