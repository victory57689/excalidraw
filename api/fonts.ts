// GET  /api/fonts              -> 已发布字体列表（浏览器 FontFace 用，公开只读）
// GET  /api/fonts?code=&version= -> 字体二进制（按魔数返回正确 Content-Type）
// PUT  /api/fonts?token=       -> 一次性上传（font_publish 签发的 10 分钟令牌；
//                                校验 wOF2/wOFF/OTTO/\x00\x01\x00\x00 魔数，≤1MB，
//                                base64 存 Redis，发布记录补上 fileUrl）
import type { Readable } from "node:stream";
import { BoardError, getRedis, isBoardStoreConfigured } from "./_lib/board.js";

export const maxDuration = 30;

const MAX_FONT_BYTES = 1_000_000;

type FontRecord = {
  name: string;
  code: number;
  version: string;
  glyphs: string;
  note?: string;
  fileUrl?: string;
  updatedAt: string;
};

type Req = Readable & {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

type Res = {
  setHeader(name: string, value: string): void;
  status(code: number): Res;
  json(body: unknown): void;
  end(chunk?: string | Uint8Array): void;
};

const FONT_LIST_KEY = "mcp:fonts";
const fileKey = (code: number, version: string) =>
  `mcp:font-file:${code}:${version}`;
const uploadTokenKey = (token: string) => `mcp:font-upload:${token}`;

const MAGIC: Array<{ bytes: number[]; contentType: string }> = [
  { bytes: [0x77, 0x4f, 0x46, 0x32], contentType: "font/woff2" }, // wOF2
  { bytes: [0x77, 0x4f, 0x46, 0x46], contentType: "font/woff" }, // wOFF
  { bytes: [0x4f, 0x54, 0x54, 0x4f], contentType: "font/otf" }, // OTTO
  { bytes: [0x00, 0x01, 0x00, 0x00], contentType: "font/ttf" }, // TTF
];

const sniff = (buf: Buffer) =>
  MAGIC.find((m) => m.bytes.every((b, i) => buf[i] === b));

const readBody = async (req: Req): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_FONT_BYTES) {
        reject(new BoardError(413, "font_too_large", "字体文件超过 1MB 上限"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const notConfigured = (res: Res) =>
  res.status(503).json({
    error: "not_configured",
    message: "服务端未配置 Upstash Redis",
  });

const handleList = async (res: Res) => {
  const redis = getRedis();
  const raw = await redis.hgetall<Record<string, FontRecord>>(FONT_LIST_KEY);
  const fonts = Object.values(raw ?? {}).sort((a, b) => a.code - b.code);
  return res.status(200).json({ fonts });
};

const handleDownload = async (res: Res, code: string, version: string) => {
  const redis = getRedis();
  const encoded = await redis.get<string>(fileKey(Number(code), version));
  if (!encoded) {
    return res
      .status(404)
      .json({ error: "not_found", message: "该编号的此版本字体不存在" });
  }
  const buf = Buffer.from(encoded, "base64");
  const magic = sniff(buf);
  res.setHeader("Content-Type", magic?.contentType ?? "application/octet-stream");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.status(200);
  res.end(buf);
};

const handleUpload = async (req: Req, res: Res, token: string) => {
  if (!token) {
    return res
      .status(401)
      .json({ error: "invalid_token", message: "缺少上传令牌" });
  }
  const redis = getRedis();
  // Upstash SDK 会自动 JSON 反序列化：mcp.ts 存的已是对象，兼容字符串形态
  const raw = await redis.get<FontRecord | string>(uploadTokenKey(token));
  if (!raw) {
    return res.status(403).json({
      error: "invalid_token",
      message: "令牌不存在或已过期（10 分钟有效、只能用一次）",
    });
  }
  const record = typeof raw === "string" ? (JSON.parse(raw) as FontRecord) : raw;

  const buf = await readBody(req);
  if (!buf.byteLength) {
    return res.status(400).json({ error: "empty_file", message: "文件内容为空" });
  }
  if (!sniff(buf)) {
    return res.status(422).json({
      error: "bad_magic",
      message: "文件开头不是 wOF2/wOFF/OTTO/TTF 魔数，拒绝入库",
    });
  }

  const fileUrl = `/api/fonts?code=${record.code}&version=${encodeURIComponent(record.version)}`;
  await redis.set(fileKey(record.code, record.version), buf.toString("base64"));
  const published: FontRecord = { ...record, fileUrl, updatedAt: new Date().toISOString() };
  await redis.hset(FONT_LIST_KEY, { [record.name]: JSON.stringify(published) });
  await redis.del(uploadTokenKey(token)); // 一次性令牌
  return res.status(200).json({ ok: true, ...published });
};

export default async function handler(req: Req, res: Res): Promise<void> {
  res.setHeader("Cache-Control", "no-store");

  if (!isBoardStoreConfigured()) {
    return notConfigured(res);
  }

  const url = new URL(req.url ?? "/api/fonts", "http://localhost");
  const method = req.method ?? "GET";

  try {
    if (method === "GET") {
      const code = url.searchParams.get("code");
      const version = url.searchParams.get("version");
      if (code && version) return await handleDownload(res, code, version);
      return await handleList(res);
    }
    if (method === "PUT") {
      return await handleUpload(req, res, url.searchParams.get("token") ?? "");
    }
    return res
      .status(405)
      .json({ error: "method_not_allowed", message: "仅支持 GET / PUT" });
  } catch (error) {
    if (error instanceof BoardError) {
      return res
        .status(error.status)
        .json({ error: error.code, message: error.message });
    }
    return res.status(502).json({
      error: "fonts_handler_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
