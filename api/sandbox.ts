/**
 * Vercel Serverless Function — GET /api/sandbox
 *
 * 为白板前端提供 OpenLabs 沙箱 code-server 的实时预览链接。
 * OPENLABS_TOKEN 只配置在 Vercel 服务端环境变量中, 前端只能拿到
 * 1 小时有效期的预览链接, 永远接触不到 token。
 */

import process from "node:process";

export const maxDuration = 60;

const API_BASE =
  process.env.OPENLABS_API_URL ??
  "https://openlabs.live/api/builder-sandbox/v1";
const PORT = 8080;
const START_DEADLINE_MS = 45_000;
const HEALTHZ_DEADLINE_MS = 30_000;

/**
 * iframe 嵌入白名单: 只允许这些域名(及其子域)的预览链接下发给前端嵌入,
 * 防止 OpenLabs 返回异常地址时把任意站点嵌进白板。
 * 可用 SANDBOX_PREVIEW_ALLOWED_HOSTS 覆盖(逗号分隔的域名后缀)。
 */
const DEFAULT_ALLOWED_PREVIEW_HOSTS = ["daytonaproxy01.net"];

const allowedPreviewHosts = (): string[] => {
  const fromEnv = process.env.SANDBOX_PREVIEW_ALLOWED_HOSTS;
  if (!fromEnv?.trim()) {
    return DEFAULT_ALLOWED_PREVIEW_HOSTS;
  }
  return fromEnv
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
};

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
  const host = url.hostname.toLowerCase();
  return allowedPreviewHosts().some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
};

type SandboxInfo = { state: string };
type ExecResult = { exitCode: number | null; result?: string };
type PreviewLink = { url: string; port: number; expiresAt: string };

export type { SandboxInfo, ExecResult, PreviewLink };

type Req = { method?: string };
type Res = {
  setHeader(name: string, value: string): void;
  status(code: number): Res;
  json(body: unknown): void;
};

class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const callApi = async <T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> => {
  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${process.env.OPENLABS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.error ?? "http_error",
      data.message ?? `OpenLabs API 返回 ${res.status}`,
    );
  }
  return data as T;
};

const exec = (
  command: string,
  options: { background?: boolean; timeout?: number } = {},
) =>
  callApi<ExecResult>("/sandbox/exec", {
    method: "POST",
    body: {
      command,
      background: options.background ?? false,
      timeout: options.timeout,
    },
  });

const waitStarted = async (): Promise<void> => {
  // 没有就建、停着就开
  let { sandbox } = await callApi<{ sandbox: SandboxInfo }>("/sandbox", {
    method: "POST",
  });
  const deadline = Date.now() + START_DEADLINE_MS;
  while (sandbox.state !== "started") {
    if (["deleted", "error", "build_failed"].includes(sandbox.state)) {
      throw new ApiError(409, "not_running", `沙箱状态异常: ${sandbox.state}`);
    }
    if (Date.now() > deadline) {
      throw new ApiError(
        504,
        "start_timeout",
        `沙箱尚未就绪 (当前 ${sandbox.state}), 请稍后重试`,
      );
    }
    await sleep(3000);
    sandbox = (await callApi<{ sandbox: SandboxInfo }>("/sandbox")).sandbox;
  }
};

const HEALTHZ_CMD = `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${PORT}/healthz`;

const ensureCodeServer = async (): Promise<void> => {
  const probe = await exec(HEALTHZ_CMD, { timeout: 15 });
  if (probe.result?.trim() === "200") {
    return;
  }

  const installed = await exec(
    "test -x $HOME/.local/bin/code-server && echo yes",
    { timeout: 15 },
  );
  if (installed.result?.trim() !== "yes") {
    // 全新沙箱: 后台安装, 让前端稍后重试
    await exec(
      "curl -fsSL https://code-server.dev/install.sh | sh -s -- --method standalone > ~/code-server-install.log 2>&1",
      { background: true },
    );
    throw new ApiError(
      503,
      "installing",
      "code-server 首次安装中, 约 1 分钟后自动重试",
    );
  }

  // pkill 模式的 [c] 写法避免匹配到执行它的 shell 自身
  await exec(
    "pkill -f '[c]ode-server --bind-addr' 2>/dev/null; sleep 1; true",
    {
      timeout: 15,
    },
  );
  await exec(
    `export PATH=$HOME/.local/bin:$PATH; code-server --bind-addr 0.0.0.0:${PORT} --auth none --disable-telemetry > ~/code-server.log 2>&1`,
    { background: true },
  );

  const deadline = Date.now() + HEALTHZ_DEADLINE_MS;
  while (Date.now() < deadline) {
    await sleep(3000);
    const health = await exec(HEALTHZ_CMD, { timeout: 15 });
    if (health.result?.trim() === "200") {
      return;
    }
  }
  throw new ApiError(
    504,
    "code_server_timeout",
    "code-server 启动超时, 请重试",
  );
};

export default async function handler(_req: Req, res: Res) {
  res.setHeader("Cache-Control", "no-store");

  if (!process.env.OPENLABS_TOKEN) {
    return res.status(500).json({
      error: "not_configured",
      message: "服务端未配置 OPENLABS_TOKEN 环境变量",
    });
  }

  try {
    await waitStarted();
    await ensureCodeServer();
    const link = await callApi<PreviewLink>("/sandbox/preview", {
      method: "POST",
      body: { port: PORT },
    });
    if (!isAllowedPreviewUrl(link.url)) {
      throw new ApiError(
        502,
        "unexpected_preview_host",
        "沙箱预览链接域名不在嵌入白名单内, 已拒绝下发",
      );
    }
    return res.status(200).json({ url: link.url, expiresAt: link.expiresAt });
  } catch (error) {
    if (error instanceof ApiError) {
      return res
        .status(error.status)
        .json({ error: error.code, message: error.message });
    }
    return res.status(500).json({
      error: "sandbox_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export {
  PORT as SANDBOX_PORT,
  ApiError as SandboxApiError,
  callApi as callSandboxApi,
  exec as execSandbox,
  ensureCodeServer,
  isAllowedPreviewUrl,
  sleep,
  waitStarted,
};
