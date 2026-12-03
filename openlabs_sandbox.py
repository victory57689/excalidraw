"""OpenLabs 学员沙箱 —— AI Builder 作业用(只依赖 Python 标准库,3.8+)。

你的 OpenLabs token 换一台云端 Linux 机器(2 核 4G),写法照着 Daytona SDK:

    import os
    from openlabs_sandbox import OpenLabs

    ol = OpenLabs()                       # 读环境变量 OPENLABS_TOKEN
    sb = ol.create()                      # 没有就建、停着就开,等到能用为止
    r = sb.process.exec("python3 -V")
    print(r.exit_code, r.result)
    sb.process.exec("python3 -m http.server 8080", background=True)   # 长期跑的服务放后台
    print(sb.get_preview_link(8080).url)  # 1 小时有效,可以直接放进 iframe
    sb.stop()                             # 停机:文件保留,不再计时
    sb.delete()                           # 删机:文件全没了

命令行也能用:
    python3 openlabs_sandbox.py status | create | exec "ls -la" | preview 8080 | stop | delete

规矩:
  - token:打开 https://openlabs.live/account ,用报名邮箱登录(邮箱里收验证码),页面上的 Lab Token 就是。它是你的身份,别写进代码、别提交到 GitHub、
    别放进前端网页 —— 只在服务器端(比如 Vercel 的环境变量)用。
  - 每人同时 1 台;每天累计开机 3 小时(UTC 0 点 = 北京时间早上 8 点重置);空闲 30 分钟自动停机。
  - 预览链接自带临时口令:拿到链接的人 1 小时内都能打开,只发给你信任的人。
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request

__version__ = "0.1.1"
DEFAULT_API = "https://openlabs.live/api/builder-sandbox/v1"  # 测试站:OPENLABS_API_URL=https://test.openlabs.live/api/builder-sandbox/v1


class OpenLabsError(Exception):
    def __init__(self, status, code, message):
        super().__init__(f"[{status} {code}] {message}")
        self.status, self.code, self.message = status, code, message


class ExecResult:
    def __init__(self, d):
        self.exit_code = d.get("exitCode")
        self.result = d.get("result", "")
        self.truncated = bool(d.get("truncated"))
        self.pid = d.get("pid")
        self.log_path = d.get("logPath")

    def __repr__(self):
        return f"ExecResult(exit_code={self.exit_code!r}, result={self.result[:200]!r})"


class PreviewLink:
    def __init__(self, d):
        self.url, self.port, self.expires_at = d["url"], d["port"], d["expiresAt"]

    def __repr__(self):
        return f"PreviewLink(port={self.port}, expires_at={self.expires_at!r})"


class _Process:
    def __init__(self, client):
        self._c = client

    def exec(self, command, cwd=None, timeout=None, background=False):
        """跑一条 shell 命令。前台最多等 120 秒;background=True 立刻返回(输出写进 result.log_path)。"""
        body = {"command": command, "background": bool(background)}
        if cwd is not None:
            body["cwd"] = cwd
        if timeout is not None:
            body["timeout"] = timeout
        return ExecResult(self._c._call("POST", "/sandbox/exec", body, timeout=(timeout or 60) + 60))


class Sandbox:
    def __init__(self, client, d):
        self._c = client
        self.state = d.get("state")
        self.created_at = d.get("createdAt")
        self.process = _Process(client)

    def refresh(self):
        s = self._c._call("GET", "/sandbox").get("sandbox")
        self.state = s["state"] if s else "deleted"
        return self

    def wait_until_started(self, timeout=300):
        t0 = time.time()
        while self.refresh().state != "started":
            if self.state in ("deleted", "error", "build_failed"):
                raise OpenLabsError(409, "not_running", f"沙箱状态 {self.state}")
            if time.time() - t0 > timeout:
                raise OpenLabsError(504, "start_timeout", f"{timeout} 秒还没开起来(现在 {self.state}),稍后再 create 一次")
            time.sleep(3)
        return self

    def get_preview_link(self, port):
        return PreviewLink(self._c._call("POST", "/sandbox/preview", {"port": int(port)}))

    def stop(self):
        self._c._call("POST", "/sandbox/stop")
        self.state = "stopped"

    def delete(self):
        self._c._call("DELETE", "/sandbox")
        self.state = "deleted"

    def __repr__(self):
        return f"Sandbox(state={self.state!r})"


class OpenLabs:
    def __init__(self, token=None, api_url=None):
        self.token = token or os.environ.get("OPENLABS_TOKEN", "")
        if not self.token.startswith("plk_"):
            raise OpenLabsError(401, "no_token", "设置环境变量 OPENLABS_TOKEN=plk_...(用报名邮箱登录 https://openlabs.live/account 拿)")
        self.api = (api_url or os.environ.get("OPENLABS_API_URL") or DEFAULT_API).rstrip("/")

    def _call(self, method, path, body=None, timeout=90):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.api + path, data=data, method=method, headers={
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
            "User-Agent": "openlabs-sandbox-py/" + __version__,
        })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            try:
                d = json.loads(e.read().decode())
            except Exception:
                d = {}
            raise OpenLabsError(e.code, d.get("error", "http_error"), d.get("message", str(e))) from None

    def status(self):
        """{'sandbox': {...} 或 None, 'usage': {'usedSeconds', 'limitSeconds', 'resetsAt'}}"""
        return self._call("GET", "/sandbox")

    def usage(self):
        return self.status()["usage"]

    def get(self):
        s = self.status()["sandbox"]
        return Sandbox(self, s) if s else None

    def create(self, wait=True, timeout=300):
        """没有就建、停着就开;wait=True 等到 started 再返回。"""
        sb = Sandbox(self, self._call("POST", "/sandbox")["sandbox"])
        return sb.wait_until_started(timeout) if wait else sb


def _main(argv):
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    ol, cmd = OpenLabs(), argv[0]
    if cmd == "status":
        print(json.dumps(ol.status(), ensure_ascii=False, indent=2))
    elif cmd == "create":
        print(ol.create())
    elif cmd == "exec" and len(argv) >= 2:
        sb = ol.get() or ol.create()
        r = sb.process.exec(" ".join(argv[1:]))
        sys.stdout.write(r.result)
        return r.exit_code or 0
    elif cmd == "preview" and len(argv) == 2:
        print((ol.get() or ol.create()).get_preview_link(int(argv[1])).url)
    elif cmd in ("stop", "delete"):
        sb = ol.get()
        if sb:
            getattr(sb, cmd)()
        print("ok")
    else:
        print("用法: python3 openlabs_sandbox.py status | create | exec <命令> | preview <端口> | stop | delete")
        return 2
    return 0


if __name__ == "__main__":
    try:
        sys.exit(_main(sys.argv[1:]))
    except OpenLabsError as e:
        print(e, file=sys.stderr)
        sys.exit(1)
