import { createHash, timingSafeEqual } from "node:crypto";
import process from "node:process";

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";

export const maxDuration = 60;

const MAX_STEPS = 12;
const MAX_HISTORY_MESSAGES = 20;
const LLM_TIMEOUT_MS = 25_000;
const TOTAL_BUDGET_MS = 50_000;
const MAX_TOOL_RESULT_CHARS = 12_000;

const chatRequestSchema = z.object({
  messages: z
    .array(
      z
        .object({
          role: z.enum(["user", "assistant"]),
          content: z.string().trim().min(1).max(8000),
        })
        .strict(),
    )
    .min(1)
    .max(40),
  boardId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
});

type ChatRequest = z.infer<typeof chatRequestSchema>;

type Req = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type Res = {
  setHeader(name: string, value: string): void;
  status(code: number): Res;
  json(body: unknown): void;
};

class ChatError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type OpenAiTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
};

type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type OpenAiMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

type ChatCompletionResponse = {
  choices?: Array<{
    finish_reason?: string;
    message?: {
      role: "assistant";
      content: string | null;
      tool_calls?: ToolCall[];
    };
  }>;
  error?: { message?: string };
};

export type ToolCallRecord = {
  name: string;
  ok: boolean;
  arguments: Record<string, unknown>;
};

const firstHeader = (
  value: string | string[] | undefined,
): string | undefined => (Array.isArray(value) ? value[0] : value);

const safeEqual = (a: string, b: string): boolean => {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
};

const extractPassword = (req: Req): string | undefined => {
  const auth = firstHeader(req.headers?.authorization);
  if (auth?.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return firstHeader(req.headers?.["x-chat-password"])?.trim();
};

const resolveMcpUrl = (req: Req): URL => {
  const explicit = process.env.MCP_URL?.trim();
  if (explicit) {
    return new URL(explicit);
  }
  const host =
    firstHeader(req.headers?.["x-forwarded-host"]) ??
    firstHeader(req.headers?.host) ??
    process.env.VERCEL_URL;
  if (!host) {
    return new URL("http://localhost:3000/api/mcp");
  }
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto =
    firstHeader(req.headers?.["x-forwarded-proto"]) ??
    (isLocal ? "http" : "https");
  return new URL(`${proto}://${host}/api/mcp`);
};

const getModelConfig = () => {
  const apiKey =
    process.env.CHAT_MODEL_API_KEY ??
    process.env.LLM_API_KEY ??
    process.env.OPENAI_API_KEY ??
    process.env.DEEPSEEK_API_KEY ??
    process.env.KIMI_API_KEY;
  if (!apiKey) {
    throw new ChatError(
      500,
      "not_configured",
      "服务端未配置聊天模型 API Key (CHAT_MODEL_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY)",
    );
  }
  return {
    apiKey,
    baseUrl: (
      process.env.CHAT_MODEL_BASE_URL ?? "https://api.deepseek.com/v1"
    ).replace(/\/+$/, ""),
    model: process.env.CHAT_MODEL ?? "deepseek-chat",
  };
};

const buildSystemPrompt = (boardId?: string): string =>
  [
    "你是 Excalidraw 白板助手，通过 MCP 工具读写白板并操作云端 VS Code 沙箱。",
    "规则：",
    "1. 修改白板前先调用 board_read 了解已有图元和 id，不要删除用户未要求删除的内容。",
    "2. 用 board_write 写入语义化图元：heading（标题）、text（正文）、list（列表，每行一条）、box（方框）、note（便签）、code（代码块）、arrow（箭头，用 from/to 引用图元 id，可加 label）。禁止传坐标和宽高。",
    "3. 写入后用 board_layout 排版：流程图/架构图用 flow，卡片/对比用 grid，文章/步骤用 document，确保无重叠。",
    "4. 写代码并运行：先 editor_setup，再 code_write 写入 ~/project 下的相对路径，code_open 在 VS Code 打开，code_run 运行并读取输出。若 code_run 返回 finished=false，用返回的 runId 再次调用 code_run 查询。",
    "5. 用中文简洁回答，只输出纯文本，不要使用 Markdown 标记（如 **、#、```）。",
    boardId
      ? `6. 当前会话默认 boardId 为 "${boardId}"，调用 board_* 工具时请显式传入该 boardId。`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

const toOpenAiTools = (
  tools: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  }>,
): OpenAiTool[] =>
  tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : null),
      parameters: tool.inputSchema ?? {
        type: "object",
        properties: {},
      },
    },
  }));

const summarizeToolArgs = (
  args: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(args).map(([key, value]) => {
      if (key === "content" && typeof value === "string") {
        return [key, `<${Buffer.byteLength(value, "utf8")} bytes>`];
      }
      if (typeof value === "string") {
        return [key, value.length > 120 ? `${value.slice(0, 120)}…` : value];
      }
      if (Array.isArray(value)) {
        return [key, `[${value.length} items]`];
      }
      return [key, value];
    }),
  );

const extractToolText = (result: {
  content?: Array<{ type: string; text?: string }>;
}): string => {
  const text = (result.content ?? [])
    .map((block) =>
      block.type === "text" ? block.text ?? "" : JSON.stringify(block),
    )
    .join("\n");
  return text.length > MAX_TOOL_RESULT_CHARS
    ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…(结果已截断)`
    : text;
};

const callChatModel = async (
  messages: OpenAiMessage[],
  tools: OpenAiTool[],
  signal: AbortSignal,
): Promise<
  NonNullable<ChatCompletionResponse["choices"]>[number]["message"]
> => {
  const { apiKey, baseUrl, model } = getModelConfig();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0.2,
    }),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as ChatCompletionResponse;
  if (!res.ok) {
    throw new ChatError(
      502,
      "model_error",
      `聊天模型返回 ${res.status}: ${data.error?.message ?? res.statusText}`,
    );
  }
  const message = data.choices?.[0]?.message;
  if (!message) {
    throw new ChatError(502, "model_empty", "聊天模型未返回有效回复");
  }
  return message;
};

const runAgentLoop = async (
  chat: ChatRequest,
  mcpUrl: URL,
  mcpKey: string,
): Promise<{
  reply: string;
  toolsCalled: ToolCallRecord[];
  steps: number;
  truncated: boolean;
}> => {
  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${mcpKey}`,
        ...(process.env.VERCEL_AUTOMATION_BYPASS_SECRET
          ? {
              "x-vercel-protection-bypass":
                process.env.VERCEL_AUTOMATION_BYPASS_SECRET,
            }
          : null),
      },
    },
  });
  const client = new Client({ name: "board-chat", version: "1.0.0" });
  const toolsCalled: ToolCallRecord[] = [];
  const startedAt = Date.now();

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const openAiTools = toOpenAiTools(tools);
    const messages: OpenAiMessage[] = [
      { role: "system", content: buildSystemPrompt(chat.boardId) },
      ...chat.messages.slice(-MAX_HISTORY_MESSAGES).map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    ];

    for (let step = 0; step < MAX_STEPS; step++) {
      const remainingMs = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (remainingMs < 3000) {
        return {
          reply:
            "处理时间较长，已执行的操作已保存到白板，请继续追问以完成剩余步骤。",
          toolsCalled,
          steps: step,
          truncated: true,
        };
      }

      const message = await callChatModel(
        messages,
        openAiTools,
        AbortSignal.timeout(Math.min(LLM_TIMEOUT_MS, remainingMs)),
      );
      if (!message) {
        throw new ChatError(502, "model_empty", "聊天模型未返回有效回复");
      }

      const toolCalls = message.tool_calls ?? [];
      if (!toolCalls.length) {
        return {
          reply: message.content?.trim() || "已完成。",
          toolsCalled,
          steps: step + 1,
          truncated: false,
        };
      }

      messages.push({
        role: "assistant",
        content: message.content ?? null,
        tool_calls: toolCalls,
      });

      for (const toolCall of toolCalls) {
        const name = toolCall.function.name;
        let parsedArgs: Record<string, unknown> = {};
        let toolText: string;
        let ok = false;

        try {
          const rawArgs = toolCall.function.arguments?.trim();
          parsedArgs = rawArgs
            ? (JSON.parse(rawArgs) as Record<string, unknown>)
            : {};
          const result = await client.callTool({ name, arguments: parsedArgs });
          ok = !result.isError;
          toolText = extractToolText(result);
        } catch (error) {
          toolText = `工具调用失败: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }

        toolsCalled.push({
          name,
          ok,
          arguments: summarizeToolArgs(parsedArgs),
        });
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          name,
          content: toolText,
        });
      }
    }

    return {
      reply: `已完成 ${MAX_STEPS} 步工具调用，你可以查看白板结果或继续补充指令。`,
      toolsCalled,
      steps: MAX_STEPS,
      truncated: true,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
};

export default async function handler(req: Req, res: Res): Promise<void> {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res
      .status(405)
      .json({ error: "method_not_allowed", message: "仅支持 POST" });
  }

  // Fail closed: 未配置 CHAT_PASSWORD 时直接关闭，而不是跳过鉴权 (文档 §4.3 / §12)
  const expectedPassword = process.env.CHAT_PASSWORD;
  if (!expectedPassword) {
    return res.status(500).json({
      error: "not_configured",
      message: "服务端未配置 CHAT_PASSWORD，聊天接口已关闭",
    });
  }
  const password = extractPassword(req);
  if (!password || !safeEqual(password, expectedPassword)) {
    return res.status(401).json({
      error: "unauthorized",
      message: "聊天密码错误或缺失",
    });
  }

  const mcpKey = process.env.MCP_SERVER_KEY ?? process.env.MCP_KEY;
  if (!mcpKey) {
    return res.status(500).json({
      error: "not_configured",
      message: "服务端未配置 MCP_SERVER_KEY（或兼容的 MCP_KEY）",
    });
  }

  const parsed = chatRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "invalid_request",
      message: "请求格式不合法：messages 仅允许 user/assistant 纯文本消息",
      details: parsed.error.issues.map((issue) => issue.message),
    });
  }

  try {
    const result = await runAgentLoop(parsed.data, resolveMcpUrl(req), mcpKey);
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof ChatError) {
      return res
        .status(error.status)
        .json({ error: error.code, message: error.message });
    }
    if (error instanceof Error && error.name === "TimeoutError") {
      return res
        .status(504)
        .json({ error: "model_timeout", message: "模型响应超时，请重试" });
    }
    return res.status(502).json({
      error: "chat_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export const __testing = {
  chatRequestSchema,
  extractPassword,
  resolveMcpUrl,
  toOpenAiTools,
  safeEqual,
};
