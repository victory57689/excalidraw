#!/bin/sh
# Claude Code PreToolUse 客户端 hook（作业 §8.1）：
# 在 code_run 请求发出之前检查【用户本机】1 分钟负载，过高则拦截（exit 2），
# 原因经 stderr 回传给模型。matcher 见 hooks.json，必须写完整工具名。
# 注意：判断的是用户电脑，不是沙箱容器；容器侧拦截由服务端 hook 负责。
# 需要 sh（macOS / Linux / WSL / Git Bash 均可）。
THRESHOLD="${BOARD_HOOK_CPU_THRESHOLD:-80}"
LOAD="$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)"
BLOCK="$(awk -v l="$LOAD" -v t="$THRESHOLD" 'BEGIN { print (l + 0 > t + 0) ? "1" : "0" }')"
if [ "$BLOCK" = "1" ]; then
  echo "pre-code-run hook: 本机 1 分钟负载 ${LOAD} 超过阈值 ${THRESHOLD}，已拦截 code_run，请稍后重试" >&2
  exit 2
fi
exit 0
