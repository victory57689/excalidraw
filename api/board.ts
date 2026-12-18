import {
  BoardError,
  isBoardStoreConfigured,
  normalizeBoardId,
  readBoard,
} from "./_lib/board.js";

export const maxDuration = 15;

type Req = {
  method?: string;
  query?: Record<string, string | string[] | undefined>;
  url?: string;
};

type Res = {
  setHeader(name: string, value: string): void;
  status(code: number): Res;
  json(body: unknown): void;
};

const resolveBoardId = (req: Req): string | undefined => {
  const fromQuery = Array.isArray(req.query?.boardId)
    ? req.query?.boardId[0]
    : req.query?.boardId;
  if (fromQuery) {
    return fromQuery;
  }
  if (req.url) {
    const url = new URL(req.url, "http://localhost");
    return url.searchParams.get("boardId") ?? undefined;
  }
  return undefined;
};

export default async function handler(req: Req, res: Res): Promise<void> {
  res.setHeader("Cache-Control", "no-store");

  if (req.method && req.method !== "GET") {
    return res
      .status(405)
      .json({ error: "method_not_allowed", message: "仅支持 GET" });
  }

  if (!isBoardStoreConfigured()) {
    return res.status(503).json({
      error: "not_configured",
      message: "服务端未配置 Upstash Redis",
    });
  }

  try {
    const board = await readBoard(normalizeBoardId(resolveBoardId(req)));
    return res.status(200).json({
      boardId: board.id,
      version: board.version,
      mode: board.mode,
      width: board.width,
      updatedAt: board.updatedAt,
      items: board.items,
    });
  } catch (error) {
    if (error instanceof BoardError) {
      return res
        .status(error.status)
        .json({ error: error.code, message: error.message });
    }
    return res.status(502).json({
      error: "board_read_failed",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
