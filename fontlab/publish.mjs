#!/usr/bin/env node
/**
 * 发布 agent（验收项 7）：读 fontlab/progress.jsonl，把 ready 且未上线的版本
 * 经 MCP font_publish + 一次性 PUT 地址发布，然后在 inbox.md 给字体 agent 留言。
 *
 * 幂等：先查 font_list，同一 name+version 已有 fileUrl → 什么都不做。
 * 密钥从 ../../.env.local 的 MCP_SERVER_KEY 读（也可用 BOARD_KEY / MCP_KEY 环境变量）。
 * 用法: node fontlab/publish.mjs [--message "留言内容"] [--dry-run]
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(DIR);
const PRODUCTION = "https://peter.builder.openlabs.live";

// —— 密钥（不打印）——
const loadEnvFile = (file) => {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!process.env[m[1]]) process.env[m[1]] = val;
  }
};
loadEnvFile(path.join(ROOT, ".env.local"));
const MCP_KEY = process.env.MCP_SERVER_KEY ?? process.env.MCP_KEY ?? process.env.BOARD_KEY;
if (!MCP_KEY) throw new Error("缺少 MCP 密钥（MCP_SERVER_KEY / BOARD_KEY）");
const MCP_URL = process.env.MCP_URL ?? `${PRODUCTION}/api/mcp`;
const ORIGIN = new URL(MCP_URL).origin; // 上传与校验跟随 MCP 入口（本地联调走 harness）

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const mcpCall = async (tool, args = {}) => {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${MCP_KEY}` } },
  });
  const client = new Client({ name: "font-publisher", version: "1.0.0" });
  try {
    await client.connect(transport);
    const res = await client.callTool({ name: tool, arguments: args });
    return JSON.parse(res.content[0].text);
  } finally {
    await client.close().catch(() => undefined);
  }
};

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const msgIdx = argv.indexOf("--message");
const customMessage = msgIdx !== -1 ? argv[msgIdx + 1] : null;

// 1) 读 progress.jsonl：每个字体最新 ready 版本
const progressFile = path.join(DIR, "progress.jsonl");
const entries = existsSync(progressFile)
  ? readFileSync(progressFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  : [];
const ready = new Map();
for (const e of entries) {
  if (e.status === "ready" && e.file) ready.set(e.font, e);
}

if (!ready.size) {
  console.log("progress.jsonl 里没有 ready 版本，什么都不做。");
  process.exit(0);
}

// 2) font_list：同一版本已上线则跳过（幂等）
const { fonts } = await mcpCall("font_list");
const actions = [];
for (const [font, entry] of ready) {
  const existing = fonts.find((f) => f.name === font);
  if (existing && existing.version === entry.version && existing.fileUrl) {
    console.log(`${font} ${entry.version} 已上线（编号 ${existing.code}），跳过。`);
    continue;
  }
  actions.push({ font, entry, existing });
}

if (!actions.length) {
  console.log("没有新版本需要发布（重复运行结果一样）。");
  process.exit(0);
}

// 3) 发布每个待上线版本
const inboxFile = path.join(DIR, "inbox.md");
for (const { font, entry } of actions) {
  const localFile = path.join(DIR, entry.file);
  if (!existsSync(localFile)) {
    console.error(`本地文件缺失: ${entry.file}，跳过 ${font} ${entry.version}`);
    continue;
  }
  if (dryRun) {
    console.log(`[dry-run] 将发布 ${font} ${entry.version}（${entry.file}）`);
    continue;
  }
  const pub = await mcpCall("font_publish", {
    name: font,
    version: entry.version,
    glyphs: entry.glyphs,
    note: entry.note ?? "",
  });
  if (pub.alreadyPublished) {
    console.log(`${font} ${entry.version} 服务端已有同版本记录，跳过上传。`);
    continue;
  }
  const uploadUrl = new URL(pub.uploadUrl, ORIGIN);
  const body = readFileSync(localFile);
  const put = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": "font/woff2" },
    body,
  });
  if (!put.ok) {
    console.error(`上传失败 ${put.status}: ${(await put.text()).slice(0, 200)}`);
    process.exit(1);
  }
  const fileUrl = new URL(
    `/api/fonts?code=${pub.code}&version=${encodeURIComponent(entry.version)}`,
    ORIGIN,
  );
  const check = await fetch(fileUrl);
  const head = Buffer.from(await check.arrayBuffer()).subarray(0, 4).toString("latin1");
  if (!check.ok || head !== "wOF2") {
    console.error(`上线校验失败: GET ${fileUrl} -> ${check.status} magic=${head}`);
    process.exit(1);
  }
  const message =
    customMessage ??
    `${font} ${entry.version} 已上线（编号 ${pub.code}，${entry.file}，${entry.glyphs}）。已抽查下载魔数 wOF2。请写一行字目检；若有可读性问题请出下一版并在 progress 里 ack 本条。`;
  appendFileSync(
    inboxFile,
    `\n[${new Date().toISOString()}] publisher → font-agent\n${message}\n`,
    "utf8",
  );
  console.log(`已发布 ${font} ${entry.version}，编号 ${pub.code}，留言已写入 inbox.md`);
}
