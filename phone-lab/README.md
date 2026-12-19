# phone-lab · 验收项 5（手机排版）并行探索实验室

五个 agent 会话并行探索五种「把白板条目重排给 375px 宽屏幕」的方案。
每个会话只许改自己的方案文件和自己的 scratch 目录；共用文件（本 README、
screenshot.mjs、boards/、notes.txt）只读，notes.txt 除外（见协议）。

## 统一接口

每个方案一个文件：`plan-<n>-<名称>.mjs`，导出：

```js
// items: 语义化条目（见 boards/*.json，无坐标），不要依赖输入里的几何信息
// opts: { width: 375, plan: <可选参数对象> }
// 返回：排好版的条目数组；非 arrow 条目必须带 x/y/width/height（可带 fontSize）
export async function run(items, opts) { return positionedItems; }
```

arrow 条目保留 from/to/label（可加 points），截图脚本自动画线。

## 截图 / 自检（所有方案共用）

```bash
node phone-lab/screenshot.mjs <方案.mjs> <白板.json> [宽度=375] [输出.svg]
# 例：
node phone-lab/screenshot.mjs phone-lab/plan-s5-rules-baseline.mjs \
  phone-lab/boards/article-flow.json 375 phone-lab/shots/s5-article-flow.svg
```

脚本会把排版的客观问题打成 WARNING 注释进 SVG（缺几何/越界/重叠/箭头
穿框/箭头悬空），并输出到 stdout。截图对照表就靠它。

## notes.txt 协议（照作业 §7，必须遵守）

- **只追加**。每条记录 = 一行抬头 + 最多八行正文，用**一次** `>>` 写完
  （两个会话同时写也不会搅在一起）。绝不修改、删除别人的内容。
- 时间一律 `date -u +%Y-%m-%dT%H:%M:%SZ`，记录编号 `S<会话号>#<自增序号>`。
- 抬头格式：`[<UTC时间>] S<n> <方案名> <finding|reply|result> #<k>`
- **每一轮先读**：开始新尝试前，先读完上次之后新增的所有记录；
  回答点了自己名字的问题用 `reply S#k`。
- **写发现，不写打算**。每截完一轮图追加一条 finding：试了什么、
  哪块白板的截图里出现了什么、别人能拿去用什么。走不通也是发现。
- **借了要说**：用别人的想法写 `borrowed S<a>#<b>: ...`。
- 结束时追加一条 `result`：最终方案、在三块白板上的表现、从别人那里拿了什么。
- 最后由协调者追加一条 `summary` 定推荐方案。

## 并发保护（machine_busy 锁，工具已内置）

notes.txt 由 `notes-lock.mjs` 保护：写之前必须先获得排他锁
`phone-lab/.notes.lock`（JSON `{sid, at, pid}`，即 busy 标记）。

- 看到别人持锁未过期 = **machine_busy**：退避 200–350ms 抖动重试，
  等 15s 仍拿不到就以退出码 3 报错（附持锁者与持锁时长），调用方稍后重试。
- 持锁崩溃留下的锁 120s 后自动过期，可被抢占，不会死锁。
- 锁内只做一件事：一条记录一次 `appendFileSync` 写完（小文件单写原子）。
  所有写入必须经工具完成，**不要手动 `echo >> notes.txt`**。

进程内调用：

```js
import { withNotesLock, appendRecord } from "./notes-lock.mjs";
await withNotesLock("S2", () =>
  appendRecord({ sid: "S2", label: "jevTemplate", kind: "finding", lines: ["…"] }));
```

CLI 调用（外部 agent / 人工会话）：

```bash
node phone-lab/notes-append.mjs --sid S2 --kind finding --body "第一行" "第二行"
echo "正文" | node phone-lab/notes-append.mjs --sid S2 --kind finding   # 退出码 3 = machine_busy
```

## 五个并行会话怎么跑

每个会话一个终端（五个 Claude Code / Codex / Kimi 窗口同理，
把 `run-session.mjs` 换成各自方案内的探索流程即可）：

```bash
node phone-lab/run-session.mjs S1 &
node phone-lab/run-session.mjs S2 &
node phone-lab/run-session.mjs S3 &
node phone-lab/run-session.mjs S4 &
node phone-lab/run-session.mjs S5 &
wait
```

每个会话：先读别人新增记录 → 自己的方案 × 三块白板（article-flow /
code-walkthrough / brainstorm）各截一版 375px 图 → 每条 finding 经锁
追加 → 结束写 result。S1/S2 无 `TYPESAFE_API_KEY` 时走确定性 mock；
S4 需要任一聊天模型 key（`LLM_API_KEY` 等）；S3/S5 零依赖。

## 本地验证（五分钟）

```bash
# 1) 锁与 machine_busy：8 个写入者并发抢锁，全部成功且不串行覆盖
for i in $(seq 1 8); do node phone-lab/notes-append.mjs --sid S$((i%5+1)) \
  --kind finding --body "并发测试 $i" & done; wait

# 2) 单会话全流程（S5 零依赖最快）
node phone-lab/run-session.mjs S5

# 3) 核对：记录编号按 S<n> 各自连续，正文无交叉
cat phone-lab/notes.txt
```
