"""沙箱环境探测测试脚本。

验证当前运行环境的基本能力边界：
- Python 版本与平台信息
- 工作区文件读写
- 环境变量访问
- 子进程执行
- 网络连通性
- 常用标准库可用性
"""

import os
import platform
import subprocess
import sys
import tempfile
from pathlib import Path

WORKSPACE = Path(__file__).resolve().parent


def check_python_info():
    print(f"[python] {sys.version.split()[0]} ({sys.executable})")
    print(f"[platform] {platform.platform()}")


def check_filesystem():
    test_file = WORKSPACE / ".sandbox_write_test"
    try:
        test_file.write_text("ok", encoding="utf-8")
        assert test_file.read_text(encoding="utf-8") == "ok"
        test_file.unlink()
        print("[filesystem] workspace read/write: OK")
    except Exception as e:
        print(f"[filesystem] workspace read/write: FAIL ({e})")

    try:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "probe.txt").write_text("tmp ok", encoding="utf-8")
        print("[filesystem] temp directory: OK")
    except Exception as e:
        print(f"[filesystem] temp directory: FAIL ({e})")


def check_env():
    keys = ["PATH", "HOME", "USERPROFILE", "OS"]
    for key in keys:
        value = os.environ.get(key)
        status = "set" if value else "missing"
        print(f"[env] {key}: {status}")


def check_subprocess():
    try:
        result = subprocess.run(
            [sys.executable, "-c", "print('subprocess ok')"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        ok = result.returncode == 0 and "subprocess ok" in result.stdout
        print(f"[subprocess] {'OK' if ok else 'FAIL'}: {result.stdout.strip()}")
    except Exception as e:
        print(f"[subprocess] FAIL ({e})")


def check_network():
    import socket
    import urllib.request

    try:
        socket.setdefaulttimeout(5)
        with urllib.request.urlopen("https://example.com", timeout=5) as resp:
            print(f"[network] OK (HTTP {resp.status})")
    except Exception as e:
        print(f"[network] restricted or unavailable ({type(e).__name__}: {e})")


def check_stdlib():
    modules = ["json", "hashlib", "sqlite3", "ctypes"]
    for name in modules:
        try:
            __import__(name)
            print(f"[stdlib] {name}: OK")
        except Exception as e:
            print(f"[stdlib] {name}: FAIL ({e})")


def main():
    print("=== sandbox probe ===")
    check_python_info()
    check_filesystem()
    check_env()
    check_subprocess()
    check_network()
    check_stdlib()
    print("=== done ===")


if __name__ == "__main__":
    main()
