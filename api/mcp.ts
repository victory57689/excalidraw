import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import process from "node:process";
import { Readable } from "node:stream";

import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";

import {
  BoardError,
  LAYOUT_MODES,
  boardItemInputSchema,
  clearBoard,
  deleteBoardItems,
  getRedis,
  isBoardStoreConfigured,
  layoutBoard,
  readBoard,
  writeBoardItems,
} from "./_lib/board.js";
import {
  SANDBOX_PORT,
  SandboxApiError,
  callSandboxApi,
  ensureCodeServer,
  execSandbox,
  isAllowedPreviewUrl,
  sleep,
  waitStarted,
} from "./sandbox.js";

import type {
  AuthInfo,
  CallToolResult,
  ServerContext,
} from "@modelcontextprotocol/server";
import type { PreviewLink, SandboxInfo } from "./sandbox.js";

export const maxDuration = 60;

const CALL_LOG_KEY = "mcp:calls";
const CALL_LOG_LIMIT = 500;
const CPU_BUSY_THRESHOLD = Number(process.env.MCP_CPU_BUSY_THRESHOLD ?? 80);
const DEFAULT_RUN_TIMEOUT_SEC = 15;
const MAX_RUN_TIMEOUT_SEC = 40;

const textResult = (payload: unknown, isError = false): CallToolResult => ({
  ...(isError ? { isError: true } : null),
  content: [
    {
      type: "text",
      text:
        typeof payload === "string"
          ? payload
          : JSON.stringify(payload, null, 2),
    },
  ],
});

const safeEqual = (a: string, b: string): boolean => {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
};

const verifyKey = async (
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> => {
  const expected = process.env.MCP_SERVER_KEY ?? process.env.MCP_KEY;
  if (!expected || !bearerToken || !safeEqual(bearerToken, expected)) {
    return undefined;
  }
  return {
    token: bearerToken,
    clientId: "bearer-agent",
    scopes: ["board:read", "board:write", "code:run"],
  };
};

const requireSandboxReady = async (): Promise<void> => {
  if (!process.env.OPENLABS_TOKEN) {
    throw new BoardError(500, "not_configured", "服务端未配置 OPENLABS_TOKEN");
  }
  try {
    await waitStarted();
  } catch (error) {
    if (error instanceof SandboxApiError) {
      throw new BoardError(error.status, error.code, error.message);
    }
    throw error;
  }
};

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, `'\\''`)}'`;

const normalizeProjectPath = (rawPath: string): string => {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:\//.test(trimmed)
  ) {
    throw new BoardError(
      400,
      "invalid_path",
      `只允许 ~/project 下的相对路径: ${rawPath}`,
    );
  }
  const segments = trimmed.split("/").filter((seg) => seg && seg !== ".");
  if (!segments.length || segments.some((seg) => seg === "..")) {
    throw new BoardError(
      400,
      "invalid_path",
      `路径不能包含 .. 或为空: ${rawPath}`,
    );
  }
  return segments.join("/");
};

const summarizeArgs = (args: unknown): Record<string, unknown> => {
  if (!args || typeof args !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => {
      if (key === "content" && typeof value === "string") {
        return [key, `<${Buffer.byteLength(value, "utf8")} bytes>`];
      }
      if (typeof value === "string") {
        return [key, value.length > 160 ? `${value.slice(0, 160)}…` : value];
      }
      if (Array.isArray(value)) {
        return [key, `[${value.length} items]`];
      }
      return [key, value];
    }),
  );
};

type CallLogEntry = {
  id: string;
  at: string;
  tool: string;
  clientId: string;
  ok: boolean;
  refused: boolean;
  durationMs: number;
  args: Record<string, unknown>;
  error?: string;
  exitCode?: number | null;
  finished?: boolean;
};

const appendCallLog = async (entry: CallLogEntry): Promise<void> => {
  if (!isBoardStoreConfigured()) {
    return;
  }
  try {
    const redis = getRedis();
    await redis.lpush(CALL_LOG_KEY, JSON.stringify(entry));
    await redis.ltrim(CALL_LOG_KEY, 0, CALL_LOG_LIMIT - 1);
  } catch {
    // 日志失败不影响工具调用本身
  }
};

type ToolHandler<Args> = (
  args: Args,
  ctx: ServerContext,
) => Promise<CallToolResult>;

const withHooks = <Args>(
  toolName: string,
  handler: ToolHandler<Args>,
): ToolHandler<Args> => {
  return async (args, ctx) => {
    const startedAt = Date.now();
    const clientId = ctx.http?.authInfo?.clientId ?? "unknown";
    const baseEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      tool: toolName,
      clientId,
      args: summarizeArgs(args),
    };

    try {
      if (toolName === "code_run") {
        const status = await readMachineStatus();
        if (
          status.cpuBusyPercent !== null &&
          status.cpuBusyPercent > CPU_BUSY_THRESHOLD
        ) {
          throw new BoardError(
            429,
            "machine_busy",
            `沙箱 CPU 繁忙 (${status.cpuBusyPercent.toFixed(
              1,
            )}% > ${CPU_BUSY_THRESHOLD}%)，已拒绝 code_run，请稍后重试`,
          );
        }
      }

      const result = await handler(args, ctx);
      const structured = result.structuredContent as
        | { exitCode?: number | null; finished?: boolean }
        | undefined;
      await appendCallLog({
        ...baseEntry,
        ok: !result.isError,
        refused: false,
        durationMs: Date.now() - startedAt,
        ...(structured?.exitCode !== undefined
          ? { exitCode: structured.exitCode }
          : null),
        ...(structured?.finished !== undefined
          ? { finished: structured.finished }
          : null),
      });
      return result;
    } catch (error) {
      const code = error instanceof BoardError ? error.code : "tool_error";
      const message = error instanceof Error ? error.message : String(error);
      await appendCallLog({
        ...baseEntry,
        ok: false,
        refused: code === "machine_busy",
        durationMs: Date.now() - startedAt,
        error: `${code}: ${message}`,
      });
      return textResult({ error: code, message }, true);
    }
  };
};

type MachineStatus = {
  state: string;
  cpuCount: number | null;
  cpuBusyPercent: number | null;
  memoryUsedBytes: number | null;
  memoryLimitBytes: number | null;
  memoryUsedPercent: number | null;
};

const CGROUP_PROBE_CMD = [
  `cpu_max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo "max 100000")`,
  `u1=$(awk '/usage_usec/{print $2}' /sys/fs/cgroup/cpu.stat 2>/dev/null || echo 0)`,
  `sleep 1`,
  `u2=$(awk '/usage_usec/{print $2}' /sys/fs/cgroup/cpu.stat 2>/dev/null || echo 0)`,
  `mem_max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo "max")`,
  `mem_cur=$(cat /sys/fs/cgroup/memory.current 2>/dev/null || echo 0)`,
  `printf '%s\\n%s\\n%s\\n%s\\n%s\\n' "$cpu_max" "$u1" "$u2" "$mem_max" "$mem_cur"`,
].join("; ");

const readMachineStatus = async (): Promise<MachineStatus> => {
  await requireSandboxReady();
  const [{ sandbox }, probe] = await Promise.all([
    callSandboxApi<{ sandbox: SandboxInfo }>("/sandbox"),
    execSandbox(CGROUP_PROBE_CMD, { timeout: 15 }),
  ]);
  const [
    cpuMax = "max 100000",
    u1 = "0",
    u2 = "0",
    memMax = "max",
    memCur = "0",
  ] = (probe.result ?? "").trim().split("\n");

  const [quotaRaw, periodRaw] = cpuMax.trim().split(/\s+/);
  const quota = Number(quotaRaw);
  const period = Number(periodRaw) || 100_000;
  const cpuCount =
    quotaRaw === "max" || !Number.isFinite(quota) || quota <= 0
      ? null
      : quota / period;

  const usageDelta = Number(u2) - Number(u1);
  // 读取容器 cgroup v2 而非宿主机的 /proc/loadavg (文档 §8.1)
  const cpuBusyPercent =
    cpuCount && cpuCount > 0 && Number.isFinite(usageDelta) && usageDelta >= 0
      ? Math.min(100, Math.max(0, (usageDelta / (cpuCount * 1_000_000)) * 100))
      : null;

  const memoryUsedBytes = Number.isFinite(Number(memCur))
    ? Number(memCur)
    : null;
  const memoryLimitBytes =
    memMax.trim() !== "max" && Number.isFinite(Number(memMax))
      ? Number(memMax)
      : null;
  const memoryUsedPercent =
    memoryUsedBytes !== null && memoryLimitBytes
      ? (memoryUsedBytes / memoryLimitBytes) * 100
      : null;

  return {
    state: sandbox.state,
    cpuCount,
    cpuBusyPercent,
    memoryUsedBytes,
    memoryLimitBytes,
    memoryUsedPercent,
  };
};

const TMUX_SESSION = "main";
const VSCODE_SETTINGS_PATH =
  "$HOME/.local/share/code-server/User/settings.json";

const VSCODE_SETTINGS_JSON = JSON.stringify(
  {
    "terminal.integrated.defaultProfile.linux": "tmux-main",
    "terminal.integrated.profiles.linux": {
      "tmux-main": {
        path: "tmux",
        args: ["new-session", "-A", "-s", TMUX_SESSION],
      },
    },
  },
  null,
  2,
);

const ensureTmuxReady = async (): Promise<void> => {
  const setupCmd = [
    `export PATH=$HOME/.local/bin:$PATH`,
    `if ! command -v tmux >/dev/null 2>&1; then sudo apt-get update -qq && sudo apt-get install -y tmux; fi`,
    `mkdir -p ~/project ~/.mcp-runs "$(dirname "${VSCODE_SETTINGS_PATH}")"`,
    `if [ ! -f "${VSCODE_SETTINGS_PATH}" ]; then printf '%s' ${shellQuote(
      VSCODE_SETTINGS_JSON,
    )} > "${VSCODE_SETTINGS_PATH}"; fi`,
    `tmux has-session -t ${TMUX_SESSION} 2>/dev/null || tmux new-session -d -s ${TMUX_SESSION} -c ~/project`,
  ].join("; ");
  const result = await execSandbox(setupCmd, { timeout: 90 });
  if (result.exitCode !== 0) {
    throw new BoardError(
      502,
      "editor_setup_failed",
      `tmux 初始化失败: ${result.result ?? `exit ${result.exitCode}`}`,
    );
  }
};

const runInTerminal = async (
  command: string,
  timeoutSec: number,
): Promise<{
  finished: boolean;
  runId: string;
  exitCode: number | null;
  output: string;
}> => {
  await requireSandboxReady();
  await ensureTmuxReady();

  const runId = randomUUID().replace(/-/g, "").slice(0, 12);
  const dir = `$HOME/.mcp-runs`;
  const script = [
    `cd "$HOME/project"`,
    `( ${command} ) 2>&1 | tee "${dir}/${runId}.log"`,
    `echo \${PIPESTATUS[0]} > "${dir}/${runId}.exit"`,
  ].join("\n");
  const encoded = Buffer.from(script, "utf8").toString("base64");

  const launch = await execSandbox(
    `echo ${shellQuote(
      encoded,
    )} | base64 -d > "${dir}/${runId}.sh" && tmux send-keys -t ${TMUX_SESSION} "bash ~/.mcp-runs/${runId}.sh" Enter`,
    { timeout: 15 },
  );
  if (launch.exitCode !== 0) {
    throw new BoardError(
      502,
      "terminal_send_failed",
      `无法写入 VS Code 终端: ${launch.result ?? "unknown error"}`,
    );
  }

  const deadline = Date.now() + timeoutSec * 1000;
  let output = "";
  while (Date.now() < deadline) {
    await sleep(1500);
    const poll = await execSandbox(
      `if [ -f "${dir}/${runId}.exit" ]; then echo "EXIT:$(cat "${dir}/${runId}.exit")"; else echo "RUNNING"; fi; tail -c 16000 "${dir}/${runId}.log" 2>/dev/null || true`,
      { timeout: 15 },
    );
    const raw = poll.result ?? "";
    const newlineIdx = raw.indexOf("\n");
    const header = (newlineIdx === -1 ? raw : raw.slice(0, newlineIdx)).trim();
    output = newlineIdx === -1 ? "" : raw.slice(newlineIdx + 1);
    if (header.startsWith("EXIT:")) {
      const code = Number(header.slice(5).trim());
      return {
        finished: true,
        runId,
        exitCode: Number.isFinite(code) ? code : null,
        output,
      };
    }
  }

  return { finished: false, runId, exitCode: null, output };
};

const pollRun = async (
  runId: string,
): Promise<{
  finished: boolean;
  runId: string;
  exitCode: number | null;
  output: string;
}> => {
  await requireSandboxReady();
  const dir = `$HOME/.mcp-runs`;
  const poll = await execSandbox(
    `if [ -f "${dir}/${runId}.exit" ]; then echo "EXIT:$(cat "${dir}/${runId}.exit")"; else echo "RUNNING"; fi; tail -c 16000 "${dir}/${runId}.log" 2>/dev/null || true`,
    { timeout: 15 },
  );
  const raw = poll.result ?? "";
  const newlineIdx = raw.indexOf("\n");
  const header = (newlineIdx === -1 ? raw : raw.slice(0, newlineIdx)).trim();
  const output = newlineIdx === -1 ? "" : raw.slice(newlineIdx + 1);
  if (header.startsWith("EXIT:")) {
    const code = Number(header.slice(5).trim());
    return {
      finished: true,
      runId,
      exitCode: Number.isFinite(code) ? code : null,
      output,
    };
  }
  return { finished: false, runId, exitCode: null, output };
};

type FontRecord = {
  name: string;
  code: number;
  version: string;
  glyphs: string;
  note?: string;
  fileUrl?: string;
  updatedAt: string;
};

const FONTS_KEY = "mcp:fonts";
const FONT_CODE_SEQ_KEY = "mcp:fonts:next-code";

const boardIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .optional()
  .describe('白板 ID，默认 "main"；字体白板请显式传 "fonts"');

const mcpHandler = createMcpHandler(
  (server) => {
    server.registerTool(
      "board_read",
      {
        description:
          "读取白板上的语义化图元（含 id、尺寸、坐标、箭头连接和版本号）",
        inputSchema: z.object({ boardId: boardIdSchema }),
      },
      withHooks("board_read", async ({ boardId }) => {
        const board = await readBoard(boardId);
        return textResult(board);
      }),
    );

    server.registerTool(
      "board_write",
      {
        description:
          "向白板添加或更新图元（heading/text/list/note/box/code/arrow）。不要传坐标，服务端会自动排版；箭头用 from/to 引用图元 id",
        inputSchema: z.object({
          boardId: boardIdSchema,
          items: z.array(boardItemInputSchema).min(1).max(100),
        }),
      },
      withHooks("board_write", async ({ boardId, items }) => {
        const { result } = await writeBoardItems(boardId, items);
        return textResult(result);
      }),
    );

    server.registerTool(
      "board_layout",
      {
        description:
          "对整块白板重新排版，模式为 document（文档流）、grid（网格）或 flow（流程图）",
        inputSchema: z.object({
          boardId: boardIdSchema,
          mode: z.enum(LAYOUT_MODES),
          width: z.number().min(320).max(2400).optional(),
          columns: z.number().int().min(1).max(4).optional(),
        }),
      },
      withHooks("board_layout", async ({ boardId, mode, width, columns }) => {
        const { result } = await layoutBoard(boardId, { mode, width, columns });
        return textResult(result);
      }),
    );

    server.registerTool(
      "board_delete",
      {
        description: "按 id 删除白板图元（关联箭头会一并删除）",
        inputSchema: z.object({
          boardId: boardIdSchema,
          ids: z.array(z.string().min(1)).min(1),
        }),
      },
      withHooks("board_delete", async ({ boardId, ids }) => {
        const { result } = await deleteBoardItems(boardId, ids);
        return textResult(result);
      }),
    );

    server.registerTool(
      "board_clear",
      {
        description: "清空整块白板的 MCP 图元（不影响用户手绘元素）",
        inputSchema: z.object({ boardId: boardIdSchema }),
      },
      withHooks("board_clear", async ({ boardId }) => {
        const { result } = await clearBoard(boardId);
        return textResult(result);
      }),
    );

    server.registerTool(
      "editor_setup",
      {
        description:
          "启动云端 OpenLabs 沙箱和 code-server，安装并配置 tmux 会话 main 作为 VS Code 默认终端，返回预览链接",
        inputSchema: z.object({ boardId: boardIdSchema }),
      },
      withHooks("editor_setup", async () => {
        await requireSandboxReady();
        await ensureCodeServer();
        await ensureTmuxReady();
        const link = await callSandboxApi<PreviewLink>("/sandbox/preview", {
          method: "POST",
          body: { port: SANDBOX_PORT },
        });
        if (!isAllowedPreviewUrl(link.url)) {
          throw new BoardError(
            502,
            "unexpected_preview_host",
            "沙箱预览链接域名不在白名单内",
          );
        }
        return textResult({
          ok: true,
          tmuxSession: TMUX_SESSION,
          previewUrl: link.url,
          expiresAt: link.expiresAt,
        });
      }),
    );

    server.registerTool(
      "code_write",
      {
        description:
          "把代码写入云端沙箱 ~/project 下的相对路径（自动创建目录，禁止绝对路径和 ..）",
        inputSchema: z.object({
          path: z.string().min(1).max(500),
          content: z.string().max(500_000),
        }),
      },
      withHooks("code_write", async ({ path, content }) => {
        await requireSandboxReady();
        const relPath = normalizeProjectPath(path);
        const target = `$HOME/project/${relPath}`;
        const dir = target.slice(0, target.lastIndexOf("/"));
        const encoded = Buffer.from(content, "utf8").toString("base64");
        const res = await execSandbox(
          `mkdir -p "${dir}" && echo ${shellQuote(
            encoded,
          )} | base64 -d > "${target}"`,
          { timeout: 20 },
        );
        if (res.exitCode !== 0) {
          throw new BoardError(
            502,
            "write_failed",
            res.result ?? "写入文件失败",
          );
        }
        return textResult({
          path: relPath,
          bytes: Buffer.byteLength(content, "utf8"),
        });
      }),
    );

    server.registerTool(
      "code_open",
      {
        description:
          "在浏览器中的 VS Code 编辑器标签页里打开 ~/project 下的文件",
        inputSchema: z.object({ path: z.string().min(1).max(500) }),
      },
      withHooks("code_open", async ({ path }) => {
        await requireSandboxReady();
        const relPath = normalizeProjectPath(path);
        const openCmd = [
          `export PATH=$HOME/.local/bin:$PATH`,
          `SOCK=$(ls -t /tmp/vscode-ipc-*.sock 2>/dev/null | head -n 1)`,
          `if [ -z "$SOCK" ]; then echo "NO_IPC_SOCK: 请先在浏览器打开一次 VS Code 面板"; exit 1; fi`,
          `VSCODE_IPC_HOOK_CLI="$SOCK" code-server --reuse-window "$HOME/project/${relPath}"`,
        ].join("; ");
        const res = await execSandbox(openCmd, { timeout: 20 });
        if (res.exitCode !== 0) {
          throw new BoardError(
            409,
            "open_failed",
            res.result?.includes("NO_IPC_SOCK")
              ? "未找到 VS Code IPC socket，请先在浏览器中打开 VS Code 面板后重试"
              : `打开文件失败: ${res.result ?? res.exitCode}`,
          );
        }
        return textResult({ opened: relPath });
      }),
    );

    server.registerTool(
      "code_run",
      {
        description:
          "在 VS Code 终端（tmux 会话 main）中实时运行命令，并把退出码和输出返回给 agent。执行前会检查沙箱 CPU 占用",
        inputSchema: z
          .object({
            command: z.string().min(1).max(10_000).optional(),
            runId: z
              .string()
              .regex(/^[a-f0-9]{12}$/)
              .optional(),
            timeout: z.number().min(1).max(MAX_RUN_TIMEOUT_SEC).optional(),
          })
          .refine((val) => Boolean(val.command || val.runId), {
            message: "command 和 runId 至少提供一个",
          }),
      },
      withHooks("code_run", async ({ command, runId, timeout }) => {
        const result =
          runId && !command
            ? await pollRun(runId)
            : await runInTerminal(command!, timeout ?? DEFAULT_RUN_TIMEOUT_SEC);
        return textResult(
          {
            ...result,
            ...(result.finished
              ? null
              : {
                  hint: `命令仍在运行，可稍后传 runId="${result.runId}" 查询结果`,
                }),
          },
          result.finished && result.exitCode !== 0,
        );
      }),
    );

    server.registerTool(
      "machine_status",
      {
        description: "查看云端沙箱状态及容器 cgroup v2 的 CPU / 内存占用",
        inputSchema: z.object({}),
      },
      withHooks("machine_status", async () => {
        const status = await readMachineStatus();
        return textResult(status);
      }),
    );

    server.registerTool(
      "runs_recent",
      {
        description:
          "读取最近的 MCP 工具调用日志（含调用方、耗时、成败与拒绝原因）",
        inputSchema: z.object({
          limit: z.number().int().min(1).max(200).optional(),
        }),
      },
      withHooks("runs_recent", async ({ limit }) => {
        const raw = await getRedis().lrange(CALL_LOG_KEY, 0, (limit ?? 50) - 1);
        const calls = raw.map((entry) =>
          typeof entry === "string"
            ? (JSON.parse(entry) as CallLogEntry)
            : entry,
        );
        return textResult({ calls });
      }),
    );

    server.registerTool(
      "font_list",
      {
        description: "列出已通过 MCP 发布的字体及其固定编号、版本和文件地址",
        inputSchema: z.object({}),
      },
      withHooks("font_list", async () => {
        const raw = await getRedis().hgetall<Record<string, FontRecord>>(
          FONTS_KEY,
        );
        const fonts = Object.values(raw ?? {}).sort((a, b) => a.code - b.code);
        return textResult({ fonts });
      }),
    );

    server.registerTool(
      "font_publish",
      {
        description:
          "登记一个新字体版本并返回 10 分钟有效的一次性上传 URL；同一 name+version 重复调用不会重复发布",
        inputSchema: z.object({
          name: z.string().min(1).max(64),
          version: z.string().min(1).max(32),
          glyphs: z.string().min(1).max(500),
          note: z.string().max(1000).optional(),
        }),
      },
      withHooks("font_publish", async ({ name, version, glyphs, note }) => {
        const redis = getRedis();
        const existing = await redis.hget<FontRecord>(FONTS_KEY, name);
        if (existing?.version === version && existing.fileUrl) {
          return textResult({
            alreadyPublished: true,
            name,
            code: existing.code,
            version,
            fileUrl: existing.fileUrl,
          });
        }

        const code =
          existing?.code ?? (await redis.incr(FONT_CODE_SEQ_KEY)) + 999;
        const token = randomUUID();
        const record: FontRecord = {
          name,
          code,
          version,
          glyphs,
          ...(note ? { note } : null),
          updatedAt: new Date().toISOString(),
        };
        await redis.set(`mcp:font-upload:${token}`, JSON.stringify(record), {
          ex: 600,
        });
        return textResult({
          alreadyPublished: false,
          name,
          code,
          version,
          uploadUrl: `/api/fonts?token=${token}`,
          expiresIn: 600,
        });
      }),
    );
  },
  {
    serverInfo: { name: "excalidraw-board", version: "1.0.0" },
  },
);

const handleMcp = withMcpAuth(mcpHandler, verifyKey, { required: true });

type NodeReq = Readable & {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

type NodeRes = {
  statusCode: number;
  headersSent?: boolean;
  setHeader(name: string, value: string): void;
  write(chunk: Uint8Array): boolean;
  end(chunk?: string | Uint8Array): void;
};

const firstHeader = (
  value: string | string[] | undefined,
): string | undefined => (Array.isArray(value) ? value[0] : value);

const toWebRequest = (req: NodeReq): Request => {
  const proto = firstHeader(req.headers["x-forwarded-proto"]) ?? "https";
  const host =
    firstHeader(req.headers["x-forwarded-host"]) ??
    firstHeader(req.headers.host) ??
    "localhost";
  const url = new URL(req.url ?? "/api/mcp", `${proto}://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  const method = req.method ?? "POST";
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody ? Readable.toWeb(req) : undefined;
  return new Request(url, {
    method,
    headers,
    ...(body ? { body, duplex: "half" } : null),
  } as RequestInit);
};

export default async function handler(
  req: NodeReq,
  res: NodeRes,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  try {
    const webResponse = await handleMcp(toWebRequest(req));
    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (webResponse.body) {
      const reader = webResponse.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value?.byteLength) {
          res.write(Buffer.from(value));
        }
      }
    }
    res.end();
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(
      JSON.stringify({
        error: "mcp_handler_error",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

export const __testing = {
  normalizeProjectPath,
  safeEqual,
  summarizeArgs,
  toWebRequest,
};
