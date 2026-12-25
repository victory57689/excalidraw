// 验收 7 字体渲染验证（独立组件，不改动已验收的同步/对话框逻辑）
//
// 机制（作业 §9.2）：
// 1) 轮询 /api/fonts 公开列表，发现字体版本变化 → new FontFace(`"<code>"`, url)
//    → await load → document.fonts.add → FONT_FAMILY[`"<code>"`] = code。
// 2) 拉取 /api/board?boardId=fonts 的文本条目，以 fontFamily="<code>" 写成场景文字元素。
// 3) 新版本上线后（同编号、新 fileUrl），替换 FontFace 并 refresh + updateScene，
//    白板上已有的字自动按新版字体重画——编号不变。
import { FONT_FAMILY } from "@excalidraw/excalidraw";
import { getFontString } from "@excalidraw/common";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useRef } from "react";

const FONTS_API = "/api/fonts";
const FONTS_BOARD_ID = "fonts";
const POLL_MS = 4000;

type PublishedFont = {
  name: string;
  code: number;
  version: string;
  fileUrl?: string;
};

type FontsBoardItem = {
  id: string;
  type: string;
  text?: string;
};

// CSS 侧族名（FONT_FAMILY 反查键、canvas font 字符串用，带引号）；
// FontFace 注册用裸名 String(code)，两边由 CSS 引号规则关联（作业 §9.2）
const cssFamilyOf = (code: number) => `"${code}"`;
const faceFamilyOf = (code: number) => `${code}`;

export const BoardFontLoader = ({
  excalidrawAPI,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI | null;
}) => {
  const loadedRef = useRef(new Map<number, { version: string; face: FontFace }>());
  const sceneIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!excalidrawAPI) return;
    let cancelled = false;
    const ownerWindow = window;

    const registerFont = async (font: PublishedFont) => {
      if (!font.fileUrl) return;
      const prev = loadedRef.current.get(font.code);
      if (prev && prev.version === font.version) return; // 同版本不重复加载

      const face = new FontFace(faceFamilyOf(font.code), `url(${font.fileUrl})`, {
        style: "normal",
        weight: "400",
      });
      await face.load();
      if (cancelled) return;
      if (prev) ownerWindow.document.fonts.delete(prev.face); // 同编号换文件
      ownerWindow.document.fonts.add(face);
      // Excalidraw 数字编号认字体：键为带引号的族名，值为数字编号
      (FONT_FAMILY as Record<string, number>)[cssFamilyOf(font.code)] = font.code;
      loadedRef.current.set(font.code, { version: font.version, face });
      // 调试可见性：把当前状态写进标题栏（浏览器标签可直读）
      const fontString = getFontString({
        fontSize: 36,
        fontFamily: font.code,
      } as never);
      ownerWindow.document.title = `font:${font.code}@${font.version} [${fontString}] check:${
        ownerWindow.document.fonts.check(`12px ${cssFamilyOf(font.code)}`)
          ? "ok"
          : "missing"
      }`;
      // 字体就绪后再量字宽重画，避免标题被截（作业 §12）
      excalidrawAPI.updateScene({ elements: excalidrawAPI.getSceneElements() });
      excalidrawAPI.refresh();
    };

    const syncFontBoardTexts = async (code: number) => {
      const res = await fetch(`/api/board?boardId=${FONTS_BOARD_ID}`);
      if (!res.ok) return;
      const board = (await res.json()) as { items?: FontsBoardItem[] };
      // 只取带 id 和正文（text）的条目，避免无 text 项在后续取值时抛错
      const items = (board.items ?? []).filter(
        (item): item is FontsBoardItem & { id: string; text: string } =>
          typeof item?.id === "string" &&
          typeof item.text === "string" &&
          item.text.trim().length > 0,
      );
      if (!items.length) return;

      const existing = new Map(
        excalidrawAPI
          .getSceneElements()
          .map((el: { id: string }) => [el.id, el]),
      );
      const next = [...excalidrawAPI.getSceneElements()];
      // updateScene 不会重算文字尺寸，必须自带 width/height，否则渲染被跳过
      const measureCtx = ownerWindow.document
        .createElement("canvas")
        .getContext("2d");
      items.forEach((item, index) => {
        const id = `fontdemo_${item.id}`;
        const text = item.text.replace(/\r?\n/g, " ").slice(0, 200);
        const fontSize = 36;
        let width = text.length * fontSize * 0.6;
        if (measureCtx) {
          measureCtx.font = `${fontSize}px ${cssFamilyOf(code)}`;
          width = measureCtx.measureText(text).width;
        }
        const element = {
          id,
          type: "text",
          x: 0,
          y: index * 80,
          width,
          height: fontSize * 1.25,
          text,
          originalText: text,
          fontSize,
          fontFamily: code, // 数字编号：getFontFamilyString 按 id 反查 FONT_FAMILY
          angle: 0,
          strokeColor: "#1e1e1e",
          backgroundColor: "transparent",
          fillStyle: "solid",
          strokeWidth: 1,
          strokeStyle: "solid",
          roughness: 0,
          opacity: 100,
          groupIds: [],
          frameId: null,
          roundness: null,
          isDeleted: false,
          boundElements: null,
          updated: Date.now(),
          link: null,
          locked: false,
          autoResize: true,
          lineHeight: 1.25,
          containerId: null,
        };
        const idx = next.findIndex((el) => el.id === id);
        if (idx === -1) next.push(element as never);
        else next[idx] = { ...existing.get(id)!, ...element } as never;
        sceneIdsRef.current.add(id);
      });
      excalidrawAPI.updateScene({ elements: next as never });
      // 读回场景 + 字体解析诊断，一并写进标题栏
      const after = excalidrawAPI.getSceneElements() as unknown as Array<{
        id: string;
      }>;
      const fontString = getFontString({ fontSize: 36, fontFamily: code } as never);
      const probe = ownerWindow.document.createElement("canvas").getContext("2d");
      let wCustom = -1;
      let wSans = -1;
      if (probe) {
        probe.font = `36px ${cssFamilyOf(code)}`;
        wCustom = probe.measureText("A").width;
        probe.font = "36px sans-serif";
        wSans = probe.measureText("A").width;
      }
      ownerWindow.document.title = `font:${code} demo:${after.filter((e) =>
        e.id.startsWith("fontdemo_"),
      ).length}/${after.length} [${fontString}] check:${
        ownerWindow.document.fonts.check(`12px ${cssFamilyOf(code)}`)
          ? "ok"
          : "missing"
      } wA:${wCustom}/${wSans}`;
    };

    const tick = async () => {
      try {
        const res = await fetch(FONTS_API);
        if (!res.ok) {
          ownerWindow.document.title = `fonts-http-${res.status}`;
          return;
        }
        const { fonts } = (await res.json()) as { fonts: PublishedFont[] };
        for (const font of fonts) {
          await registerFont(font);
        }
        const withCode = fonts.find((f) => loadedRef.current.has(f.code));
        if (withCode) {
          await syncFontBoardTexts(withCode.code);
        } else {
          ownerWindow.document.title = "font:none";
        }
      } catch (error) {
        // 异常必须可见（验收约束：不静默跳过）
        ownerWindow.document.title = `font-err: ${String(
          error instanceof Error ? error.message : error,
        ).slice(0, 80)}`;
      }
    };

    void tick();
    const timer = ownerWindow.setInterval(() => void tick(), POLL_MS);
    return () => {
      cancelled = true;
      ownerWindow.clearInterval(timer);
    };
  }, [excalidrawAPI]);

  return null;
};
