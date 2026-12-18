import process from "node:process";

import { Redis } from "@upstash/redis";
import { z } from "zod";

export const BOARD_ITEM_TYPES = [
  "heading",
  "text",
  "list",
  "note",
  "box",
  "code",
  "arrow",
] as const;

export const LAYOUT_MODES = ["document", "grid", "flow"] as const;

export const PHONE_ROLES = [
  "title",
  "concept",
  "step",
  "peer",
  "code",
  "output",
  "aside",
] as const;

export const DEFAULT_BOARD_ID = "main";
export const MCP_ELEMENT_PREFIX = "mcp_";
export const DEFAULT_BOARD_WIDTH = 720;

const EXCALIFONT = 5;
const CASCADIA = 3;
const BOUND_TEXT_PADDING = 5;

export type BoardItemType = typeof BOARD_ITEM_TYPES[number];
export type LayoutMode = typeof LAYOUT_MODES[number];
export type PhoneRole = typeof PHONE_ROLES[number];

export const boardItemInputSchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .optional(),
    type: z.enum(BOARD_ITEM_TYPES),
    text: z.string().max(20_000).optional(),
    from: z.string().min(1).max(64).optional(),
    to: z.string().min(1).max(64).optional(),
    label: z.string().max(500).optional(),
    role: z.enum(PHONE_ROLES).optional(),
    priority: z.number().min(0).max(1).optional(),
    color: z.string().max(64).optional(),
    backgroundColor: z.string().max(64).optional(),
  })
  .strict();

export type BoardItemInput = z.infer<typeof boardItemInputSchema>;

type BoardItemGeometry = {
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
  points?: [number, number][];
  labelWidth?: number;
  labelHeight?: number;
};

export type BoardNodeItem = BoardItemGeometry &
  Omit<BoardItemInput, "id" | "type"> & {
    id: string;
    type: Exclude<BoardItemType, "arrow">;
    text: string;
  };

export type BoardArrowItem = BoardItemGeometry & {
  id: string;
  type: "arrow";
  from: string;
  to: string;
  label?: string;
  role?: PhoneRole;
  priority?: number;
  color?: string;
  backgroundColor?: string;
};

export type BoardItem = BoardNodeItem | BoardArrowItem;

const isArrowItem = (item: BoardItem): item is BoardArrowItem =>
  item.type === "arrow";

export type Board = {
  id: string;
  version: number;
  mode: LayoutMode;
  width: number;
  items: BoardItem[];
  updatedAt: string;
};

export type LayoutOptions = {
  mode?: LayoutMode;
  width?: number;
  columns?: number;
  x?: number;
  y?: number;
};

export class BoardError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const normalizeBoardId = (boardId?: string): string => {
  const id = boardId?.trim() || DEFAULT_BOARD_ID;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new BoardError(
      400,
      "invalid_board_id",
      `非法 boardId: ${id} (仅允许字母、数字、_、-，最长 64 字符)`,
    );
  }
  return id;
};

const boardKey = (boardId: string) => `board:${boardId}`;

const emptyBoard = (boardId: string): Board => ({
  id: boardId,
  version: 0,
  mode: "document",
  width: DEFAULT_BOARD_WIDTH,
  items: [],
  updatedAt: new Date().toISOString(),
});

let redisClient: Redis | null = null;

export const isBoardStoreConfigured = (): boolean =>
  Boolean(
    (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) &&
      (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN),
  );

export const getRedis = (): Redis => {
  if (!isBoardStoreConfigured()) {
    throw new BoardError(
      500,
      "not_configured",
      "服务端未配置 Upstash Redis (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
    );
  }
  if (!redisClient) {
    redisClient = Redis.fromEnv();
  }
  return redisClient;
};

const parseBoard = (boardId: string, raw: unknown): Board => {
  if (!raw) {
    return emptyBoard(boardId);
  }
  const parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as Board;
  return {
    ...emptyBoard(boardId),
    ...parsed,
    id: boardId,
    items: Array.isArray(parsed.items) ? parsed.items : [],
  };
};

export const readBoard = async (boardId?: string): Promise<Board> => {
  const id = normalizeBoardId(boardId);
  const raw = await getRedis().get<unknown>(boardKey(id));
  return parseBoard(id, raw);
};

const CAS_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
local currentVersion = 0
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and decoded['version'] then
    currentVersion = tonumber(decoded['version']) or 0
  end
end
if currentVersion ~= tonumber(ARGV[1]) then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

const updateBoard = async <T>(
  boardId: string | undefined,
  mutator: (board: Board) => { board: Board; result: T },
): Promise<{ board: Board; result: T }> => {
  const id = normalizeBoardId(boardId);
  const redis = getRedis();
  const key = boardKey(id);

  for (let attempt = 0; attempt < 6; attempt++) {
    const current = parseBoard(id, await redis.get<unknown>(key));
    const next = mutator(current);
    const nextBoard: Board = {
      ...next.board,
      id,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const committed = await redis.eval<[string, string], number>(
      CAS_SCRIPT,
      [key],
      [String(current.version), JSON.stringify(nextBoard)],
    );
    if (Number(committed) === 1) {
      return { board: nextBoard, result: next.result };
    }
  }
  throw new BoardError(409, "write_conflict", "白板写入冲突，请重试");
};

const isFullWidthCode = (code: number): boolean =>
  (code >= 0x1100 && code <= 0x115f) ||
  (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
  (code >= 0xac00 && code <= 0xd7a3) ||
  (code >= 0xf900 && code <= 0xfaff) ||
  (code >= 0xfe30 && code <= 0xfe6f) ||
  (code >= 0xff00 && code <= 0xff60) ||
  (code >= 0xffe0 && code <= 0xffe6) ||
  (code >= 0x1f300 && code <= 0x1faff) ||
  (code >= 0x20000 && code <= 0x3fffd);

const charWidth = (char: string, fontSize: number, monospace: boolean) => {
  const code = char.codePointAt(0) ?? 0;
  if (isFullWidthCode(code)) {
    return fontSize * 1.05;
  }
  if (monospace) {
    return fontSize * 0.64;
  }
  if (char === " ") {
    return fontSize * 0.32;
  }
  if (/[iIljft.,;:'!|]/.test(char)) {
    return fontSize * 0.32;
  }
  if (/[mwMW@%~]/.test(char)) {
    return fontSize * 0.86;
  }
  if (/[A-Z0-9]/.test(char)) {
    return fontSize * 0.66;
  }
  if (/[a-z]/.test(char)) {
    return fontSize * 0.56;
  }
  if (/[()[\]{}]/.test(char)) {
    return fontSize * 0.4;
  }
  return fontSize * 0.55;
};

const estimateLineWidth = (
  line: string,
  fontSize: number,
  monospace = false,
): number => {
  let width = 0;
  for (const char of line) {
    width += charWidth(char, fontSize, monospace);
  }
  // 手写字体各字形宽度有浮动，留出余量避免浏览器端测量后溢出裁剪
  return width * (monospace ? 1.05 : 1.1);
};

const wrapLine = (
  line: string,
  fontSize: number,
  maxWidth: number,
  monospace = false,
): string[] => {
  if (!line) {
    return [""];
  }
  if (estimateLineWidth(line, fontSize, monospace) <= maxWidth) {
    return [line];
  }
  const tokens = line.match(
    /[\u2E80-\u9FFF\uF900-\uFAFF]|[A-Za-z0-9_'-]+|\s+|./gu,
  ) ?? [line];
  const lines: string[] = [];
  let current = "";

  for (const token of tokens) {
    if (/^\s+$/.test(token) && !current) {
      continue;
    }
    const candidate = current + token;
    if (estimateLineWidth(candidate, fontSize, monospace) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current.trimEnd());
      current = "";
    }
    if (/^\s+$/.test(token)) {
      continue;
    }
    if (estimateLineWidth(token, fontSize, monospace) <= maxWidth) {
      current = token;
      continue;
    }
    for (const char of token) {
      if (
        current &&
        estimateLineWidth(current + char, fontSize, monospace) > maxWidth
      ) {
        lines.push(current);
        current = char;
      } else {
        current += char;
      }
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines.length ? lines : [""];
};

const wrapText = (
  text: string,
  fontSize: number,
  maxWidth: number,
  monospace = false,
): string[] =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .split("\n")
    .flatMap((line) =>
      wrapLine(line, fontSize, Math.max(24, maxWidth), monospace),
    );

const maxLineWidth = (
  lines: string[],
  fontSize: number,
  monospace = false,
): number =>
  Math.max(
    0,
    ...lines.map((line) => estimateLineWidth(line, fontSize, monospace)),
  );

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

const STYLE_DEFAULTS: Record<
  Exclude<BoardItemType, "arrow">,
  {
    fontSize: number;
    fontFamily: number;
    lineHeight: number;
    textAlign: "left" | "center";
    verticalAlign: "top" | "middle";
    strokeColor: string;
    backgroundColor: string;
  }
> = {
  heading: {
    fontSize: 28,
    fontFamily: EXCALIFONT,
    lineHeight: 1.25,
    textAlign: "left",
    verticalAlign: "top",
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
  },
  text: {
    fontSize: 20,
    fontFamily: EXCALIFONT,
    lineHeight: 1.25,
    textAlign: "left",
    verticalAlign: "top",
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
  },
  list: {
    fontSize: 20,
    fontFamily: EXCALIFONT,
    lineHeight: 1.25,
    textAlign: "left",
    verticalAlign: "top",
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
  },
  box: {
    fontSize: 20,
    fontFamily: EXCALIFONT,
    lineHeight: 1.25,
    textAlign: "center",
    verticalAlign: "middle",
    strokeColor: "#1e1e1e",
    backgroundColor: "#e7f5ff",
  },
  note: {
    fontSize: 20,
    fontFamily: EXCALIFONT,
    lineHeight: 1.25,
    textAlign: "left",
    verticalAlign: "middle",
    strokeColor: "#1e1e1e",
    backgroundColor: "#fff3bf",
  },
  code: {
    fontSize: 16,
    fontFamily: CASCADIA,
    lineHeight: 1.2,
    textAlign: "left",
    verticalAlign: "top",
    strokeColor: "#1e1e1e",
    backgroundColor: "#f1f3f5",
  },
};

export const measureBoardItem = (
  item: BoardItem,
  maxWidth: number,
): { width: number; height: number } => {
  if (item.type === "arrow") {
    const fontSize = 16;
    const lines = wrapText(item.label ?? "", fontSize, 240);
    return {
      width: Math.ceil(maxLineWidth(lines, fontSize)) + 12,
      height: lines.length * 20 + 8,
    };
  }

  const style = STYLE_DEFAULTS[item.type];
  const text = item.text ?? "";
  const { fontSize } = style;
  const lineHeightPx = Math.ceil(fontSize * style.lineHeight);

  if (item.type === "heading") {
    const lines = wrapText(text, fontSize, maxWidth - 16);
    return {
      width: clamp(
        Math.ceil(maxLineWidth(lines, fontSize)) + 16,
        120,
        maxWidth,
      ),
      height: lines.length * lineHeightPx + 8,
    };
  }

  if (item.type === "text") {
    const lines = wrapText(text, fontSize, maxWidth - 8);
    return {
      width: clamp(Math.ceil(maxLineWidth(lines, fontSize)) + 8, 60, maxWidth),
      height: lines.length * lineHeightPx + 4,
    };
  }

  if (item.type === "list") {
    const bulletWidth = estimateLineWidth("• ", fontSize);
    const rawItems = text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const entries = rawItems.length ? rawItems : [text];
    const wrapped = entries.flatMap((entry) => {
      const parts = wrapLine(entry, fontSize, maxWidth - 28 - bulletWidth);
      return parts.map((part, partIndex) => ({
        text: `${partIndex === 0 ? "• " : "  "}${part}`,
        continuation: partIndex > 0,
      }));
    });
    const width = clamp(
      Math.ceil(
        Math.max(
          ...wrapped.map(
            (line) =>
              estimateLineWidth(line.text, fontSize) +
              (line.continuation ? bulletWidth : 0),
          ),
        ),
      ) + 24,
      120,
      maxWidth,
    );
    return { width, height: wrapped.length * lineHeightPx + 12 };
  }

  if (item.type === "code") {
    const boxMax = Math.min(maxWidth, 560);
    const lines = wrapText(text, fontSize, boxMax - 32, true);
    return {
      width: clamp(
        Math.ceil(maxLineWidth(lines, fontSize, true)) + 32,
        Math.min(boxMax, 260),
        boxMax,
      ),
      height: Math.max(48, lines.length * lineHeightPx + 24),
    };
  }

  const boxMax = Math.min(maxWidth, item.type === "note" ? 320 : 360);
  const minBox = Math.min(boxMax, item.type === "note" ? 180 : 160);
  const boxPadding = BOUND_TEXT_PADDING * 2 + 30;
  const lines = wrapText(text, fontSize, boxMax - boxPadding);
  return {
    width: clamp(
      Math.ceil(maxLineWidth(lines, fontSize)) + boxPadding,
      minBox,
      boxMax,
    ),
    height: Math.max(
      item.type === "note" ? 80 : 64,
      lines.length * lineHeightPx + 36,
    ),
  };
};

const centerY = (item: BoardItem) => (item.y ?? 0) + (item.height ?? 0) / 2;
const rightX = (item: BoardItem) => (item.x ?? 0) + (item.width ?? 0);
const bottomY = (item: BoardItem) => (item.y ?? 0) + (item.height ?? 0);

type Point = [number, number];

const applyArrowGeometry = (
  arrow: BoardItem,
  absolutePoints: Point[],
): BoardItem => {
  const xs = absolutePoints.map((p) => p[0]);
  const ys = absolutePoints.map((p) => p[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const labelSize = arrow.label
    ? measureBoardItem(arrow, 240)
    : { width: 0, height: 0 };
  const width = Math.max(1, Math.max(...xs) - minX);
  const height = Math.max(1, Math.max(...ys) - minY);
  return {
    ...arrow,
    x: minX,
    y: minY,
    width,
    height,
    fontSize: 16,
    fontFamily: EXCALIFONT,
    lineHeight: 1.25,
    textAlign: "center",
    verticalAlign: "middle",
    strokeColor: arrow.color ?? "#495057",
    points: absolutePoints.map(([px, py]) => [px - minX, py - minY]),
    ...(arrow.label
      ? {
          labelWidth: labelSize.width,
          labelHeight: labelSize.height,
        }
      : null),
  };
};

const segmentHitsBox = (
  a: Point,
  b: Point,
  boxes: BoardItem[],
  ignoreIds: Set<string>,
): boolean => {
  const pad = 6;
  for (const box of boxes) {
    if (ignoreIds.has(box.id)) {
      continue;
    }
    const left = (box.x ?? 0) - pad;
    const right = rightX(box) + pad;
    const top = (box.y ?? 0) - pad;
    const bottom = bottomY(box) + pad;
    if (a[0] === b[0]) {
      const x = a[0];
      if (x > left && x < right) {
        const [y1, y2] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
        if (y2 > top && y1 < bottom) {
          return true;
        }
      }
    } else if (a[1] === b[1]) {
      const y = a[1];
      if (y > top && y < bottom) {
        const [x1, x2] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
        if (x2 > left && x1 < right) {
          return true;
        }
      }
    }
  }
  return false;
};

const routeArrows = (
  nodes: BoardItem[],
  arrows: BoardItem[],
  bounds: { left: number; right: number; top: number; bottom: number },
): BoardItem[] => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let detourLane = 0;

  return arrows.map((arrow) => {
    const from = arrow.from ? byId.get(arrow.from) : undefined;
    const to = arrow.to ? byId.get(arrow.to) : undefined;
    if (!from || !to) {
      return arrow;
    }

    const fromCenter: Point = [
      (from.x ?? 0) + (from.width ?? 0) / 2,
      centerY(from),
    ];
    const toCenter: Point = [(to.x ?? 0) + (to.width ?? 0) / 2, centerY(to)];
    const dx = toCenter[0] - fromCenter[0];
    const dy = toCenter[1] - fromCenter[1];

    let start: Point;
    let end: Point;
    if (Math.abs(dx) >= Math.abs(dy)) {
      start =
        dx >= 0 ? [rightX(from), centerY(from)] : [from.x ?? 0, centerY(from)];
      end = dx >= 0 ? [to.x ?? 0, centerY(to)] : [rightX(to), centerY(to)];
    } else {
      start =
        dy >= 0 ? [fromCenter[0], bottomY(from)] : [fromCenter[0], from.y ?? 0];
      end = dy >= 0 ? [toCenter[0], to.y ?? 0] : [toCenter[0], bottomY(to)];
    }

    const directHits = segmentHitsBox(
      start,
      end,
      nodes,
      new Set([from.id, to.id]),
    );
    if (!directHits && (start[0] === end[0] || start[1] === end[1])) {
      return applyArrowGeometry(arrow, [start, end]);
    }
    if (!directHits && Math.abs(dx) >= Math.abs(dy) && Math.abs(dy) < 2) {
      return applyArrowGeometry(arrow, [start, end]);
    }

    detourLane += 1;
    const goingUp = toCenter[1] < fromCenter[1];
    const goingLeft = toCenter[0] < fromCenter[0];

    if (goingLeft || (goingUp && Math.abs(dy) > Math.abs(dx))) {
      const gutterY = bounds.bottom + 32 + (detourLane % 6) * 22;
      const startExit: Point = [rightX(from), centerY(from)];
      const endEntry: Point = [to.x ?? 0, centerY(to)];
      return applyArrowGeometry(arrow, [
        startExit,
        [startExit[0] + 24, startExit[1]],
        [startExit[0] + 24, gutterY],
        [endEntry[0] - 24, gutterY],
        [endEntry[0] - 24, endEntry[1]],
        endEntry,
      ]);
    }

    const gutterX = bounds.right + 32 + (detourLane % 6) * 22;
    const startExit: Point = [rightX(from), centerY(from)];
    const endEntry: Point = [rightX(to), centerY(to)];
    return applyArrowGeometry(arrow, [
      startExit,
      [gutterX, startExit[1]],
      [gutterX, endEntry[1]],
      endEntry,
    ]);
  });
};

const assignLayers = (
  nodes: BoardItem[],
  arrows: BoardItem[],
): Map<string, number> => {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const outgoing = new Map<string, Set<string>>();
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    outgoing.set(node.id, new Set());
    indegree.set(node.id, 0);
  }
  for (const arrow of arrows) {
    if (
      arrow.from &&
      arrow.to &&
      nodeIds.has(arrow.from) &&
      nodeIds.has(arrow.to) &&
      arrow.from !== arrow.to &&
      !outgoing.get(arrow.from)!.has(arrow.to)
    ) {
      outgoing.get(arrow.from)!.add(arrow.to);
      indegree.set(arrow.to, indegree.get(arrow.to)! + 1);
    }
  }

  const layers = new Map<string, number>();
  const queue = nodes
    .filter((node) => indegree.get(node.id) === 0)
    .map((node) => node.id);
  for (const id of queue) {
    layers.set(id, 0);
  }

  while (queue.length) {
    const current = queue.shift()!;
    const nextLayer = (layers.get(current) ?? 0) + 1;
    for (const next of outgoing.get(current) ?? []) {
      layers.set(next, Math.max(layers.get(next) ?? 0, nextLayer));
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) {
        queue.push(next);
      }
    }
  }

  // 有环时把剩余节点放到已有前驱的下一层，避免死循环
  for (const node of nodes) {
    if (!layers.has(node.id)) {
      const predLayers = arrows
        .filter((arrow) => arrow.to === node.id && arrow.from)
        .map((arrow) => layers.get(arrow.from!))
        .filter((layer): layer is number => layer !== undefined);
      layers.set(node.id, predLayers.length ? Math.max(...predLayers) + 1 : 0);
    }
  }
  return layers;
};

export const layoutBoardItems = (
  items: BoardItem[],
  options: LayoutOptions = {},
): BoardItem[] => {
  const mode = options.mode ?? "document";
  const originX = options.x ?? 80;
  const originY = options.y ?? 80;
  const boardWidth = clamp(options.width ?? DEFAULT_BOARD_WIDTH, 320, 2400);

  const nodes = items
    .filter((item) => !isArrowItem(item))
    .map((item) => {
      const style = STYLE_DEFAULTS[item.type];
      const size = measureBoardItem(item, boardWidth);
      return {
        ...item,
        ...size,
        fontSize: style.fontSize,
        fontFamily: style.fontFamily,
        lineHeight: style.lineHeight,
        textAlign: style.textAlign,
        verticalAlign: style.verticalAlign,
        strokeColor: item.color ?? style.strokeColor,
        backgroundColor: item.backgroundColor ?? style.backgroundColor,
      };
    });
  const arrows = items.filter(isArrowItem);

  let laidOutNodes: BoardItem[] = [];

  if (mode === "document") {
    let cursorY = originY;
    let previous: BoardItem | undefined;
    const hasArrowBetween = (a?: BoardItem, b?: BoardItem) =>
      Boolean(
        a &&
          b &&
          arrows.some(
            (arrow) =>
              (arrow.from === a.id && arrow.to === b.id) ||
              (arrow.from === b.id && arrow.to === a.id),
          ),
      );

    laidOutNodes = nodes.map((node) => {
      const gap = previous ? (hasArrowBetween(previous, node) ? 56 : 28) : 0;
      cursorY += gap;
      const placed = { ...node, x: originX, y: cursorY };
      cursorY += node.height ?? 0;
      previous = placed;
      return placed;
    });
  } else if (mode === "grid") {
    const columns = clamp(options.columns ?? 2, 1, 4);
    const gapX = 64;
    const gapY = 48;
    const cellWidth = (boardWidth - (columns - 1) * gapX) / columns;
    const measured = nodes.map((node) => ({
      ...node,
      ...measureBoardItem(node, cellWidth),
    }));

    let cursorY = originY;
    for (let rowStart = 0; rowStart < measured.length; rowStart += columns) {
      const row = measured.slice(rowStart, rowStart + columns);
      const rowHeight = Math.max(...row.map((node) => node.height ?? 0));
      for (const [col, node] of row.entries()) {
        laidOutNodes.push({
          ...node,
          x: originX + col * (cellWidth + gapX),
          y: cursorY + (rowHeight - (node.height ?? 0)) / 2,
        });
      }
      cursorY += rowHeight + gapY;
    }
  } else {
    const layers = assignLayers(nodes, arrows);
    const layerCount = Math.max(0, ...layers.values()) + 1;
    const colGap = 96;
    const rowGap = 40;
    const layerWidths = Array.from({ length: layerCount }, (_, layer) =>
      Math.max(
        180,
        ...nodes
          .filter((node) => layers.get(node.id) === layer)
          .map((node) => node.width ?? 0),
      ),
    );
    const layerX: number[] = [originX];
    for (let layer = 1; layer < layerCount; layer++) {
      layerX[layer] = layerX[layer - 1] + layerWidths[layer - 1] + colGap;
    }
    const layerHeights = Array.from({ length: layerCount }, (_, layer) => {
      const members = nodes.filter((node) => layers.get(node.id) === layer);
      return (
        members.reduce((sum, node) => sum + (node.height ?? 0), 0) +
        Math.max(0, members.length - 1) * rowGap
      );
    });
    const maxLayerHeight = Math.max(0, ...layerHeights);

    for (let layer = 0; layer < layerCount; layer++) {
      const members = nodes.filter((node) => layers.get(node.id) === layer);
      let cursorY = originY + (maxLayerHeight - (layerHeights[layer] ?? 0)) / 2;
      for (const node of members) {
        laidOutNodes.push({ ...node, x: layerX[layer], y: cursorY });
        cursorY += (node.height ?? 0) + rowGap;
      }
    }
  }

  const bounds = laidOutNodes.reduce(
    (acc, node) => ({
      left: Math.min(acc.left, node.x ?? acc.left),
      right: Math.max(acc.right, rightX(node)),
      top: Math.min(acc.top, node.y ?? acc.top),
      bottom: Math.max(acc.bottom, bottomY(node)),
    }),
    {
      left: originX,
      right: originX + boardWidth,
      top: originY,
      bottom: originY,
    },
  );

  const routedArrows = routeArrows(laidOutNodes, arrows, bounds);
  const byId = new Map(laidOutNodes.map((node) => [node.id, node]));

  return items.map((item) => {
    if (isArrowItem(item)) {
      return routedArrows.find((arrow) => arrow.id === item.id) ?? item;
    }
    return byId.get(item.id) ?? item;
  });
};

const nextItemId = (used: Set<string>): string => {
  let n = 1;
  while (used.has(`b${n}`)) {
    n += 1;
  }
  return `b${n}`;
};

export const prepareBoardItems = (
  existing: BoardItem[],
  inputs: BoardItemInput[],
): BoardItem[] => {
  if (!inputs.length) {
    throw new BoardError(400, "empty_items", "items 不能为空数组");
  }
  const used = new Set(existing.map((item) => item.id));
  const batchIds = new Set<string>();

  const prepared = inputs.map((input) => {
    const id = input.id ?? nextItemId(used);
    if (batchIds.has(id)) {
      throw new BoardError(400, "duplicate_id", `同一批次中 id 重复: ${id}`);
    }
    batchIds.add(id);
    used.add(id);

    if (input.type === "arrow") {
      if (!input.from || !input.to) {
        throw new BoardError(
          400,
          "invalid_arrow",
          `箭头 ${id} 必须提供 from 和 to`,
        );
      }
      if (input.from === input.to) {
        throw new BoardError(
          400,
          "invalid_arrow",
          `箭头 ${id} 的 from 和 to 不能相同`,
        );
      }
    } else if (!input.text?.trim()) {
      throw new BoardError(
        400,
        "missing_text",
        `${input.type} 图元 ${id} 必须提供非空 text`,
      );
    }
    return { ...input, id } as BoardItem;
  });

  const nodeIds = new Set(
    [
      ...existing.filter((item) => !isArrowItem(item)),
      ...prepared.filter((item) => !isArrowItem(item)),
    ].map((item) => item.id),
  );

  for (const item of prepared) {
    if (isArrowItem(item)) {
      if (!nodeIds.has(item.from)) {
        throw new BoardError(
          400,
          "unknown_endpoint",
          `箭头 ${item.id} 的 from "${item.from}" 不是已存在的非箭头图元`,
        );
      }
      if (!nodeIds.has(item.to)) {
        throw new BoardError(
          400,
          "unknown_endpoint",
          `箭头 ${item.id} 的 to "${item.to}" 不是已存在的非箭头图元`,
        );
      }
    }
  }
  return prepared;
};

export const writeBoardItems = async (
  boardId: string | undefined,
  inputs: BoardItemInput[],
) =>
  updateBoard(boardId, (board) => {
    const prepared = prepareBoardItems(board.items, inputs);
    const byId = new Map(board.items.map((item) => [item.id, item]));
    for (const item of prepared) {
      byId.set(item.id, item);
    }
    const merged = Array.from(byId.values());
    const items = layoutBoardItems(merged, {
      mode: board.mode,
      width: board.width,
    });
    return {
      board: { ...board, items },
      result: {
        boardId: board.id,
        version: board.version + 1,
        items: items.filter((item) =>
          prepared.some((preparedItem) => preparedItem.id === item.id),
        ),
      },
    };
  });

export const deleteBoardItems = async (
  boardId: string | undefined,
  ids: string[],
) =>
  updateBoard(boardId, (board) => {
    const removed = new Set(ids);
    const items = board.items.filter(
      (item) =>
        !removed.has(item.id) &&
        !(
          item.type === "arrow" &&
          (removed.has(item.from ?? "") || removed.has(item.to ?? ""))
        ),
    );
    return {
      board: { ...board, items },
      result: {
        boardId: board.id,
        version: board.version + 1,
        deleted: ids.filter((id) => removed.has(id)),
        remaining: items.length,
      },
    };
  });

export const clearBoard = async (boardId: string | undefined) =>
  updateBoard(boardId, (board) => ({
    board: { ...board, items: [] },
    result: { boardId: board.id, version: board.version + 1, cleared: true },
  }));

export const layoutBoard = async (
  boardId: string | undefined,
  options: LayoutOptions,
) =>
  updateBoard(boardId, (board) => {
    const mode = options.mode ?? board.mode;
    const width = clamp(options.width ?? board.width, 320, 2400);
    const items = layoutBoardItems(board.items, {
      mode,
      width,
      columns: options.columns,
      x: options.x,
      y: options.y,
    });
    return {
      board: { ...board, mode, width, items },
      result: {
        boardId: board.id,
        version: board.version + 1,
        mode,
        width,
        items,
      },
    };
  });
