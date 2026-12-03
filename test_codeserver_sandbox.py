"""code-server 沙箱拉起测试（OpenLabs AI Builder 作业）。

流程：
  1. 从环境变量 OPENLABS_TOKEN 读取令牌（禁止硬编码密钥）
  2. 创建/唤醒沙箱并等待 started
  3. 探测沙箱环境（OS / 架构 / 内存 / 网络）
  4. 安装 code-server（standalone，无需 root；后台执行 + 轮询日志）
  5. 后台启动 code-server，绑定 0.0.0.0:8080
  6. 沙箱内自检 8080 端口
  7. 申请预览链接（自带 1 小时临时口令），本地验证可访问性

运行：python test_codeserver_sandbox.py
"""

import json
import sys
import time
import urllib.request

from openlabs_sandbox import OpenLabs, OpenLabsError

PORT = 8080
INSTALL_LOG = "code-server-install.log"
SERVER_LOG = "code-server.log"

results = []  # (步骤, 是否通过, 备注)


def step(name, ok, note=""):
    results.append((name, ok, note))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {note}" if note else ""), flush=True)


def run(sb, cmd, timeout=60, label=None):
    """前台执行并打印完整输出，返回 ExecResult。"""
    print(f"$ {label or cmd}", flush=True)
    r = sb.process.exec(cmd, timeout=timeout)
    out = (r.result or "").rstrip()
    if out:
        print(out, flush=True)
    print(f"(exit_code={r.exit_code})", flush=True)
    return r


def main():
    print("=== code-server 沙箱拉起测试 ===", flush=True)

    # 1-2. 建机/唤醒 -------------------------------------------------------
    ol = OpenLabs()  # 读 OPENLABS_TOKEN，缺失或格式错误会在这里抛错
    usage = ol.usage()
    print(
        f"配额: 已用 {usage['usedSeconds']}s / {usage['limitSeconds']}s, 重置时间 {usage['resetsAt']}",
        flush=True,
    )
    t0 = time.time()
    sb = ol.create(timeout=300)
    step("创建/唤醒沙箱", sb.state == "started", f"state={sb.state}, 耗时 {time.time() - t0:.0f}s")

    # 3. 环境探测 ----------------------------------------------------------
    r = run(
        sb,
        "uname -a; echo ---; cat /etc/os-release 2>/dev/null | head -3; "
        "echo ---; nproc; free -h | head -2; echo ---; id -un; echo HOME=$HOME",
        label="uname/os-release/nproc/free/id",
    )
    step("环境探测", r.exit_code == 0)

    r = run(
        sb,
        "curl -sS -o /dev/null -w 'github.com: %{http_code}\\n' --max-time 10 https://github.com; "
        "command -v curl tar",
        label="网络与依赖检查 (curl/tar)",
    )
    step("沙箱出网与依赖 (curl/tar)", r.exit_code == 0 and "200" in r.result or "301" in r.result, r.result.strip().splitlines()[0] if r.result else "")

    # 4. 安装 code-server --------------------------------------------------
    check = sb.process.exec("command -v code-server || ls $HOME/.local/bin/code-server 2>/dev/null")
    if check.exit_code == 0 and check.result.strip():
        step("安装 code-server", True, f"已存在: {check.result.strip()}")
    else:
        print(f"后台安装中，日志: ~/{INSTALL_LOG} ...", flush=True)
        sb.process.exec(
            f"curl -fsSL https://code-server.dev/install.sh | sh -s -- --method standalone "
            f"> ~/{INSTALL_LOG} 2>&1; echo $? > ~/install.exit",
            background=True,
        )
        deadline = time.time() + 420  # 下载约 100MB，给 7 分钟
        installed = False
        while time.time() < deadline:
            time.sleep(10)
            done = sb.process.exec("cat ~/install.exit 2>/dev/null")
            if done.result.strip():
                tail = sb.process.exec(f"tail -5 ~/{INSTALL_LOG}")
                print(tail.result, flush=True)
                installed = done.result.strip() == "0"
                break
            print("  ...仍在安装", flush=True)
        step("安装 code-server", installed, "standalone 方式" if installed else "超时或失败，见上方日志")

    r = run(sb, "$HOME/.local/bin/code-server --version", label="code-server --version")
    step("code-server 版本确认", r.exit_code == 0, r.result.strip().splitlines()[0] if r.result else "")

    # 5. 启动 code-server --------------------------------------------------
    # 预览链接自带临时口令（见 openlabs_sandbox.py 说明），故 --auth none
    # 注意: pgrep/pkill 的模式要用 [c] 写法, 否则 exec 的 shell 命令行自身会被匹配
    sb.process.exec("pkill -f '[c]ode-server --bind-addr' 2>/dev/null; sleep 1; true")
    sb.process.exec(
        f"export PATH=$HOME/.local/bin:$PATH; "
        f"code-server --bind-addr 0.0.0.0:{PORT} --auth none --disable-telemetry "
        f"> ~/{SERVER_LOG} 2>&1",
        background=True,
    )
    ready = False
    for _ in range(24):  # 最多 120s
        time.sleep(5)
        probe = sb.process.exec(
            f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{PORT}/healthz"
        )
        if probe.result.strip() == "200":
            ready = True
            break
    if not ready:
        tail = sb.process.exec(f"tail -20 ~/{SERVER_LOG}")
        print("--- code-server 日志尾部 ---\n" + tail.result, flush=True)
    step("启动 code-server 并就绪", ready, f"127.0.0.1:{PORT}/healthz 200" if ready else "见上方日志")

    # 6-7. 预览链接 + 本地验证 ---------------------------------------------
    link = sb.get_preview_link(PORT)
    step("申请预览链接", bool(link.url), f"port={link.port}, 过期时间 {link.expires_at}")

    local_ok, local_note = False, ""
    try:
        req = urllib.request.Request(link.url, headers={"User-Agent": "sandbox-test/0.1"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read(262144).decode("utf-8", "replace").lower()
            hit = next(
                (m for m in ("code-server", "code - oss", "vscode") if m in body), None
            )
            local_ok = resp.status == 200 and hit is not None
            local_note = f"HTTP {resp.status}, 页面标识: {hit or '未找到'}"
    except Exception as e:
        local_note = f"{type(e).__name__}: {e}"
    step("本地访问预览链接", local_ok, local_note)

    print(f"\n预览链接（1 小时内有效，勿分享给不信任的人）:\n{link.url}", flush=True)

    # 汇总 -----------------------------------------------------------------
    print("\n=== 结果汇总 ===", flush=True)
    for name, ok, note in results:
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" -- {note}" if note else ""), flush=True)
    failed = [n for n, ok, _ in results if not ok]
    print(f"=== {'全部通过' if not failed else f'{len(failed)} 项失败: ' + ', '.join(failed)} ===", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OpenLabsError as e:
        print(f"OpenLabs API 错误: {e}", file=sys.stderr, flush=True)
        sys.exit(1)
