# 第二课作业验收文档 · 白板 MCP

- **代码仓库**：https://github.com/victory57689/excalidraw （`master`）
- **线上地址**：https://peter.builder.openlabs.live （国内可访问，主验收地址）
- 备份地址：https://excalidraw-ivory-eta.vercel.app （vercel.app 域名国内网络大概率超时，仅作备用部署参考，不作为主验证地址）
- **第一课备份分支**：`lesson1`（指向 `594d616d`，线上第一课版本已由第二课替换）

---

## 验收 1：白板 MCP 和对话框 ✅

**MCP 入口**：`POST https://peter.builder.openlabs.live/api/mcp`
- Bearer 密钥鉴权，无密钥 / 错误密钥一律 401（实测双拒绝，返回 `invalid_token`）
- 13 个工具实测枚举：`board_read` `board_write` `board_layout` `board_delete` `board_clear` `editor_setup` `code_write` `code_open` `code_run` `machine_status` `runs_recent` `font_list` `font_publish`

**白板语义层**：heading / text / list / note / box / code / arrow(from,to) 七类条目，坐标全部由服务端量算（`api/_lib/board.ts`），模型不传坐标；数据存 Upstash Redis（函数实例间共享，无内存态）。

**前端增量渲染**：浏览器轮询 `/api/board`，`convertToExcalidrawElements` 转换，只替换 `mcp_` 前缀 id 的元素；单元测试 3/3（映射与箭头绑定 / 保留手绘元素 / 清空只删 mcp_），视觉截图证实手绘圆角矩形在 MCP 内容同步后原样保留。

**对话框**：`/api/chat` 为 MCP 客户端 + 模型循环（上限 12 步）。按要求配置 `CHAT_PASSWORD` 口令校验：口令错误返回 401；环境变量未配置时一律拒绝访问，不对外开放。实测「把 agent 的三个部件写到白板上并排好版」5.2 秒完成 `board_read → board_write → board_layout`，白板出现 1 标题 + 3 方框 + 3 箭头，对话框展示工具调用列表。

## 验收 2：发布出去 ✅（部分凭证延后）

- 插件市场已随仓库上线：`.claude-plugin/marketplace.json`（`openlabs-board-market` / `my-board@1.0.0`）+ `plugins/my-board/`（`plugin.json` 的 `userConfig`：`mcp_url` 默认线上地址、`api_key` 标记 sensitive；`.mcp.json` 用 `${user_config.*}` 引用）
- Claude Code 安装：`claude plugin marketplace add victory57689/excalidraw` + `claude plugin install my-board@openlabs-board-market`
- Codex 安装：`codex mcp add board --url https://peter.builder.openlabs.live/api/mcp --bearer-token-env-var BOARD_KEY`（exec 模式需 `-c mcp_servers.board.default_tools_approval_mode="approve"`）
- Kimi Code：`~/.kimi-code/mcp.json` 已配 `board` 条目（`bearerTokenEnvVar: BOARD_KEY`），**实测连通**（13 工具枚举 + `board_read` 返回 main 白板数据）
- 截图凭证：Kimi Code 连通输出（13 工具 + board_read 返回）已留存为终端记录；Claude Code / Codex / 同学本机截图因本机未装 CLI、时间所限延后（见文末「延后项」）

## 验收 3：把代码写进 VS Code ✅

正式域名实测：`code_write` 把 `demo/fib.py`（124 字节）写入云端沙箱 `~/project`（返回 `{"path":"demo/fib.py","bytes":124}`）；`editor_setup` 返回沙箱预览链接，文件在 VS Code 文件树可见。`code_open` 经 `VSCODE_IPC_HOOK_CLI` 在编辑器内打开（浏览器连上 code-server 后实测 `opened: demo/fib.py`）。

## 验收 4：在 VS Code 里运行 ✅

正式域名实测：`code_run` 把命令送入 tmux 会话 `main`，终端实时可见；MCP 交回 `finished=true, exitCode=0, output=[0, 1, 1, 2, 3, 5, 8, 13, 21, 34]`（约 7 秒）；超时返回 `finished:false + runId` 可续查。

## 验收 5：手机排版 ✅

`phone-lab/`（已入库 `d4488ea7`）：
- 五方案统一接口 `run(items, {width, plan})`：`plan-s1-jev-roles`（Jev 定角色）/ `plan-s2-jev-template`（Jev 选整板模板）/ `plan-s3-reading-page`（阅读页组件）/ `plan-s4-llm-order`（模型定序）/ `plan-s5-rules-baseline`（纯规则基线）；S1/S2 无 key 走确定性 mock，S4 接 OpenAI 兼容接口，S3/S5 零依赖
- 三块测试白板：`boards/article-flow.json`（流程图文章）/ `code-walkthrough.json`（代码讲解）/ `brainstorm.json`（头脑风暴）
- 截图对照：`shots/` 内 5 方案 × 3 白板共 15 张 375px SVG，共用 `screenshot.mjs` 输出客观问题 WARNING
- **notes.txt**（原样交付）：5 会话各 2 条 finding + S0 协调者 summary #1（**推荐 S2**：一次调用换整板骨架，成本/效果最佳；S5 作无 key 兜底；S3 作发布态阅读页；含 borrowed Sx#y 借用链）
- 并发安全：`notes-lock.mjs` machine_busy 锁（busy 标记 `.notes.lock`，抖动退避、120s 过期抢占、锁内单写原子追加）；实测 8 写入者并发无交叉、编号连续，busy 路径退出码 3 附原因；`run-session.mjs` 为单会话驱动器，五会话启动命令见 `phone-lab/README.md`
- 真实 Jev 调用：本机无 `TYPESAFE_API_KEY`，S1/S2 为确定性 mock 验证，接入真实 Jev 待 key 复测（已在 notes.txt 与 summary 中注明）

## 验收 6：hooks 和 routine ✅

**服务端 hook**：`code_run` 调用前读 cgroup v2（`/sys/fs/cgroup/cpu.max` + `cpu.stat` 差值，不读宿主机 loadavg），CPU 忙时 429 拒绝并说明原因；每次调用记入 Redis（`runs_recent` 可查）。

**N4 实测**（生产环境）：基线 busy=0.9% → 两个 `yes` 打满后 busy=99.6% → `code_run` 被拒（`machine_busy`，含原因文案）→ 杀负载后 busy=0.8% → `code_run` 恢复（exit 0）；`runs_recent` 留 refused 记录 1 条。

**客户端 hook**：`plugins/my-board/hooks/hooks.json` PreToolUse，matcher 完整格式 `mcp__plugin_my-board_board__code_run`，本机负载 >80 时 `pre-code-run.sh` 拦截（exit 2）并回传原因。（实机验证需 Claude Code 环境，延后）

**夜间 routine（GitHub Actions）**：
- 凭证运行：https://github.com/victory57689/excalidraw/actions/runs/50454261299 （workflow_dispatch，master @ `afcd8c24`，全部步骤 success）
- 产物：`reports/2026-12-19.md` 已提交入库（bot 提交 `064d2955` / `1cdf4c35`）；统计全部代码计算，模型只成文，prompt 注明忽略宿主机 host 数据；secrets 只进 job env 并 `::add-mask::` 打码
- 触发器：`workflow_dispatch` + `schedule "0 15 * * *"`（UTC，北京 23:00）；`runs_recent` 失败三次重试；脚本容错：模型不可用时回退模板成文、无变更跳过提交

## 验收 7：两个 agent 合作一款字体 ✅

- **字体**：Seedling（原创 5×7 骨架点阵，A-Z a-z 0-9 space），fontTools 生成 TTF/WOFF2；格子矩形内部不相交、轮廓同向，非零环绕规则下无镂空（`fontlab/src/build_font.py`）
- **协作约定**：`fontlab/AGENTS.md`——只追加、三态 designing/ready/ack、发出去的版本文件永不覆盖、时间一律 `date -u`；双通道：`progress.jsonl`（字体 agent）+ `inbox.md`（发布 agent，字体 agent 开工先读）
- **版本链（编号恒为 1001）**：v0.1 上线 → 发布 agent 留言三条评审（小写同大写 / 0-O 不分 / gjpqy 无下伸）→ 字体 agent 出 v0.2（小写分 x 高/上伸/下伸三组、i/j 加点、gjpqy 下伸尾巴、0 改点式零）**同编号上线** → 字体 agent ack 收尾
- **幂等（第三次运行零动作）**：发布 agent 第 3 次运行输出「Seedling 0.2 已上线（编号 1001），跳过。没有新版本需要发布（重复运行结果一样）」，零上传零留言；双版本 `GET /api/fonts?code=1001&version=0.1|0.2` 均可下载且魔数 wOF2（旧版本文件未被覆盖）
- **上传通道**：`font_publish` 签发 10 分钟一次性令牌 → `curl --data-binary` PUT `/api/fonts`（服务端校验 wOF2/wOFF/OTTO/TTF 魔数、1MB 上限、令牌一次性）→ 字体文件不进工具参数
- **服务证据**：`font_list` 返回 code=1001 / version=0.2 / fileUrl 就绪；`progress.jsonl` 4 条记录（ready→designing→ready→ack，三态齐全），`inbox.md` 两条留言链
- **白板渲染验证（FontFace）✅**：`feature/font-board-verify` 分支新增独立组件 `BoardFontLoader`（不改动已验收代码）——FontFace 加载 `/api/fonts?code=1001&version=…`，`FONT_FAMILY['"1001"']=1001` 注册，`fonts` 板测试文字以 `fontFamily=1001` 渲染；发布记录从 0.1 升到 **同编号 1001** 的 0.2 后，白板已有文字自动重绘为新版（小写 x 高/下伸、i·j 点、点式零），两张对比截图：`fontlab/shots/seedling-board-v0.1.png`（v0.1：小写同大写、0/O 不分）vs `fontlab/shots/seedling-board-v0.2.png`（v0.2：编号不变、旧字自动更新）。期间修复两处真实问题：元素需自带 width/height（updateScene 不重算文字尺寸）；FontFace 族名须用裸名 `1001`（FONT_FAMILY 键才是带引号的 `"1001"`）

---

## 交付物清单

| # | 交付物 | 状态 |
|---|---|---|
| 1 | 代码仓库 + 线上地址 | ✅ 见文首 |
| 2 | 安装证明（board_read 三客户端截图，含同学一张） | ⏸ Kimi 已通；Claude/Codex/同学截图延后 |
| 3 | 手机排版报告（方案 + 截图对照 + 推荐 + notes.txt 原样） | ✅ `phone-lab/` |
| 4 | routine 证明（Actions 运行链接 + 日报提交） | ✅ runs/50454261299 + `reports/2026-12-19.md` |
| 5 | 字体记录（progress.jsonl / inbox.md / 生成脚本 / 截图） | ✅ `fontlab/` + 白板渲染对比截图（编号 1001） |
| 6 | 任务记录（题目、改动、验证方式、AGENTS.md 规则） | ✅ 见本仓库提交记录与本文档各节验证描述 |

## 延后项汇总

1. Claude Code / Codex 客户端连通截图（本机无 CLI，需各自环境实机验证；插件市场与配置已就绪）
2. 同学本机 board_read 截图
3. 客户端 PreToolUse hook 实机验证（需 Claude Code）
4. ~~字体白板渲染（FontFace 注册 + 白板写一行字截图）~~ ✅ 已完成（feature/font-board-verify 分支）
5. S1/S2 真实 Jev 复测（待 `TYPESAFE_API_KEY`）
6. Actions cron 首次定时触发复核（北京时间今晚 23:00 后）

## 小结

P0 核心能力——白板 MCP 十三工具、对话框、云端沙箱代码读写与运行、手机排版五方案、GitHub Actions 夜间日报、Redis 持久化——均已在生产域名上完成实测并留存凭证；其余依赖特定客户端环境、外部密钥或需等待定时触发的验证项统一列为延后，凭证补齐后同步更新本文档。
