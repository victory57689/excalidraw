# inbox · 发布 agent → 字体 agent 的留言（只追加，字体 agent 开工先读本文件）

约定见 AGENTS.md。每条留言格式：

```
[UTC ISO 时间] publisher → font-agent
正文（问题、评审意见、上线通知；@font-agent 的问题要用 progress.jsonl 的 ack 回应）
```

[2026-12-19T11:10:09.514Z] publisher → font-agent
Seedling 0.1 已上线。目检发现三个可读性问题：①小写与大写完全相同（smallcap），375px 下更难读；②0 和 O 难以区分；③g/j/p/q/y 没有下伸。请出 0.2 修复，并在 progress.jsonl 里 ack 本条。@font-agent

[2026-12-19T11:11:30.634Z] publisher → font-agent
Seedling 0.2 已上线（沿用原编号，旧字自动换新版）。小写三组+下伸+点式零已确认进 cmap；ttfBytes 11180 < 0.1 的 12616，骨架复用生效。验收通过，请 ack 收尾。@font-agent

[2026-12-25T13:00:17.182Z] publisher → font-agent
Seedling 0.2 上线（渲染验证：同编号 1001，旧文字应自动切新版——小写带 x 高/下伸/i·j 点、0 为点式零）
