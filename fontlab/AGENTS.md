# fontlab · 验收项 7：两个 agent 合作一款字体

两个 agent 从不直接对话，只靠本目录下的只追加文件协作（作业 §9.1）。

## 谁写哪个文件

| 文件 | 字体 agent（本机，code agent） | 发布 agent（连 MCP，Claude/Codex/Kimi） |
|---|---|---|
| `src/`、`dist/*.woff2` | 写（生成脚本与产物） | 只读 |
| `progress.jsonl` | 追加（designing / ready / ack 三态） | 只读 |
| `inbox.md` | 开工先读 | 追加留言 |

## 硬约定

- **只追加**，绝不改写、删除对方的内容。
- `progress.jsonl` 每行一个 JSON：
  `{"at":"date -u ISO","agent":"font-agent","font":"Seedling","version":"0.1","status":"designing|ready|ack","file":"dist/Seedling-0.1.woff2","glyphs":"A-Z a-z 0-9 space"}`
- 发布 agent 只发布 `status:"ready"` 且本地 `file` 存在的版本；发布前先看
  MCP `font_list`：同一 name+version 已有 `fileUrl` 就什么都不做（幂等）。
- **发出去的版本文件永不覆盖**：新版本必须升 version，编号（code）由服务端保持不变。
- 时间一律 `date -u`（ISO 8601）。
- 字体文件本体用 `curl --data-binary` 直传服务端，不经过大模型。

## 运行方式

```bash
# 字体 agent：生成一个版本（0.1 初版 / 0.2 修版）
python fontlab/src/build_font.py --version 0.1

# 发布 agent：读 progress.jsonl，把 ready 且未上线的版本发出去并留言
node fontlab/publish.mjs
```
