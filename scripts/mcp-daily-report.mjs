#!/usr/bin/env node
/**
 * MCP 夜间日报生成（作业 §8.2 routine）。
 *
 * 流程：以 MCP 客户端身份调 runs_recent → 各工具/各客户端的调用次数、
 * 失败次数、被拦次数在代码里统计 → 模型（可选）只负责把统计写成几段话
 * → 输出 reports/YYYY-MM-DD.md（北京时间日期）。
 *
 * 环境变量（由 workflow 的 job env 注入，禁止打印）：
 *   MCP_URL / MCP_KEY            必填
 *   REPORT_LLM_API_KEY           可选；缺省时用模板成文
 *   REPORT_LLM_BASE_URL          默认 https://api.deepseek.com/v1
 *   REPORT_LLM_MODEL             默认 deepseek-chat
 *
 * 安全：发给模型的只有聚合后的统计 JSON，不含任何调用参数、密钥或 token。
 */
import { mkdir, writeFile } from "node:fs/promises";

const MCP_URL = process.env.MCP_URL;
const MCP_KEY = process.env.MCP_KEY;
if (!MCP_URL || !MCP_KEY) {
  throw new Error("缺少 MCP_URL / MCP_KEY 环境变量");
}

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const {
  StreamableHTTPClientTransport,
} = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const beijingDate = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    dateStyle: "short",
  }).format(new Date());

// 异常兜底：国际链路抖动时重试，每次重试重建连接，避免半开状态复用
const withRetry = async (label, fn, attempts = 3) => {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      console.warn(`${label} 第 ${i}/${attempts} 次失败: ${error?.message ?? error}`);
      if (i < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 3000 * i));
      }
    }
  }
  throw last;
};

const fetchCalls = () =>
  withRetry("runs_recent", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${MCP_KEY}` } },
    });
    const client = new Client({ name: "mcp-daily-report", version: "1.0.0" });
    try {
      await client.connect(transport);
      const res = await client.callTool({ name: "runs_recent", arguments: {} });
      return JSON.parse(res.content[0].text).calls ?? [];
    } finally {
      await client.close().catch(() => undefined);
    }
  });

const calls = await fetchCalls();
const total = calls.length;

const groupBy = (key) => {
  const map = new Map();
  for (const call of calls) {
    const k = call[key] ?? "unknown";
    const bucket = map.get(k) ?? { calls: 0, failed: 0, refused: 0, ms: 0 };
    bucket.calls += 1;
    if (!call.ok) bucket.failed += 1;
    if (call.refused) bucket.refused += 1;
    bucket.ms += call.durationMs ?? 0;
    map.set(k, bucket);
  }
  return [...map.entries()].sort((a, b) => b[1].calls - a[1].calls);
};

const stats = {
  date: beijingDate(),
  window: "runs_recent 全量返回（服务端保留最近若干条）",
  totalCalls: total,
  failedCalls: calls.filter((c) => !c.ok).length,
  refusedCalls: calls.filter((c) => c.refused).length,
  byTool: Object.fromEntries(
    groupBy("tool").map(([k, v]) => [
      k,
      { calls: v.calls, failed: v.failed, refused: v.refused, avgMs: Math.round(v.ms / v.calls) },
    ]),
  ),
  byClient: Object.fromEntries(
    groupBy("clientId").map(([k, v]) => [k, { calls: v.calls, failed: v.failed, refused: v.refused }]),
  ),
};

const table = (rows, header) =>
  [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");

const section = (title, entries, cols) =>
  [
    `## ${title}`,
    "",
    table(
      entries.map(([k, v]) => [k, ...cols.map((c) => v[c] ?? 0)]),
      ["名称", ...cols.map((c) => ({ calls: "调用", failed: "失败", refused: "被拦", avgMs: "平均ms" })[c])],
    ),
    "",
  ].join("\n");

const renderFallback = (s) => {
  const busiest = Object.entries(s.byTool).sort((a, b) => b[1].calls - a[1].calls)[0];
  const lines = [
    `当日共 ${s.totalCalls} 次工具调用，失败 ${s.failedCalls} 次，因沙箱繁忙被拦截 ${s.refusedCalls} 次。`,
  ];
  if (busiest) {
    lines.push(`调用最多的是 ${busiest[0]}（${busiest[1].calls} 次，平均 ${busiest[1].avgMs}ms）。`);
  }
  if (s.refusedCalls > 0) {
    lines.push("存在被拦截调用，说明高峰时段沙箱 CPU 接近上限，建议错峰运行重命令。");
  } else {
    lines.push("没有被拦截的调用，沙箱负载整体平稳。");
  }
  return lines.join("\n\n");
};

const summarizeWithModel = async (s) => {
  const apiKey = process.env.REPORT_LLM_API_KEY;
  if (!apiKey) return renderFallback(s);
  const baseUrl = (process.env.REPORT_LLM_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/+$/, "");
  const model = process.env.REPORT_LLM_MODEL ?? "deepseek-chat";
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            "你是白板 MCP 的日报撰写员。只依据用户给出的 JSON 统计写 2-3 段简短中文总结：" +
            "当日使用情况、异常（失败/被拦）与建议。数字一律以 JSON 为准；" +
            "特别注意：统计来自容器 cgroup v2，不要臆测或引用任何宿主机 host 数据（作业 §12 的坑）。",
        },
        { role: "user", content: JSON.stringify(s) },
      ],
      temperature: 0.3,
    }),
  });
  if (!res.ok) {
    console.warn(`模型成文失败 (${res.status})，退回模板成文`);
    return renderFallback(s);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content?.trim() || renderFallback(s);
};

const summary = await summarizeWithModel(stats);
const date = stats.date;
const markdown = [
  `# 白板 MCP 调用日报（${date}）`,
  "",
  `- 生成时间（北京）：${new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "long", timeStyle: "short" }).format(new Date())}`,
  `- 数据源：MCP 工具 runs_recent（${stats.window}）`,
  "",
  "## 总览",
  "",
  table(
    [
      ["总调用次数", stats.totalCalls],
      ["失败次数", stats.failedCalls],
      ["被拦截次数（machine_busy）", stats.refusedCalls],
    ],
    ["指标", "值"],
  ),
  "",
  section("各工具调用", Object.entries(stats.byTool), ["calls", "failed", "refused", "avgMs"]),
  section("各客户端调用", Object.entries(stats.byClient), ["calls", "failed", "refused"]),
  "## 总结",
  "",
  summary,
  "",
].join("\n");

await mkdir("reports", { recursive: true });
const file = `reports/${date}.md`;
await writeFile(file, markdown, "utf8");
console.log(`已生成 ${file}（${total} 条调用记录）`);
