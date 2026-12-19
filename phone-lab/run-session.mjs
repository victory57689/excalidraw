#!/usr/bin/env node
// 单会话驱动器：一个方案 × 三块测试白板 → 截图 + finding/result 追加进 notes.txt。
// 五个并行会话 = 在五个终端各跑：
//   node phone-lab/run-session.mjs S1   （S2 S3 S4 S5 同理）
//
// 每轮先读 notes.txt 里别人新增的记录（协议：先读新增，再写发现）；
// 每条记录经 notes-lock（machine_busy 锁）一次追加，崩溃锁 120s 后可抢占。
// 本文件是会话共享文件，所有会话可读；按协议只允许修复自己方案的 bug 时改自己那份 plan。
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withNotesLock, appendRecord, NOTES_PATH } from "./notes-lock.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));

const PLANS = {
  S1: { file: "plan-s1-jev-roles.mjs", label: "jevRoles" },
  S2: { file: "plan-s2-jev-template.mjs", label: "jevTemplate" },
  S3: { file: "plan-s3-reading-page.mjs", label: "readingPage" },
  S4: { file: "plan-s4-llm-order.mjs", label: "llmOrder" },
  S5: { file: "plan-s5-rules-baseline.mjs", label: "rulesBaseline" },
};
const BOARDS = ["article-flow", "code-walkthrough", "brainstorm"];

const sid = process.argv[2] ?? "";
if (!PLANS[sid]) {
  console.error("用法: node phone-lab/run-session.mjs S1|S2|S3|S4|S5");
  process.exit(2);
}
const plan = PLANS[sid];

const sinceLastRun = () => {
  // 协议：每轮先读上次之后新增的记录（这里简化输出计数，正式会话应细读内容）
  try {
    const others = readFileSync(NOTES_PATH, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("[") && !line.includes(`] ${sid} `));
    console.log(`先读：notes.txt 里其他会话记录共 ${others.length} 行抬头`);
  } catch {
    console.log("先读：notes.txt 尚不存在");
  }
};

const append = async (kind, lines) => {
  const result = await withNotesLock(sid, () =>
    appendRecord({ sid, label: plan.label, kind, lines }),
  );
  console.log(`已写 ${sid} ${kind} #${result.seq}`);
};

sinceLastRun();

let summaryRows = [];
for (const board of BOARDS) {
  const boardPath = path.join(DIR, "boards", `${board}.json`);
  if (!existsSync(boardPath)) {
    await append("finding", [`白板 ${board}.json 缺失，跳过`]);
    summaryRows.push(`${board}: 缺白板`);
    continue;
  }
  const shot = path.join(DIR, "shots", `${sid.toLowerCase()}-${board}-375.svg`);
  const run = spawnSync(
    process.execPath,
    [path.join(DIR, "screenshot.mjs"), path.join(DIR, plan.file), boardPath, "375", shot],
    { encoding: "utf8", timeout: 120_000 },
  );
  const stdout = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const warnings = stdout.split("\n").filter((line) => /WARNING/i.test(line));
  const err = run.error ? `（执行错误: ${run.error.message}）` : "";
  console.log(`${board}: warnings=${warnings.length} ${shot}`);
  await append("finding", [
    `${plan.file} × ${board}: 截图 ${path.basename(shot)}${err}`,
    `客观问题 ${warnings.length} 个${warnings[0] ? `，首个: ${warnings[0].slice(0, 80)}` : "，版面无警告"}`,
    warnings.length ? "别人可拿去用：这些 WARNING 即对照表素材" : "别人可拿去用：无警告版本可作排版参照",
  ]);
  summaryRows.push(`${board}: 警告${warnings.length}`);
}

await append("result", [
  `${plan.label} 三块白板表现 — ${summaryRows.join("；")}`,
  "推荐/不推荐理由：见各 finding 的警告分布（交报告时在此定稿）",
  "借用记录：本轮单机预演无并行借用；正式五会话运行时在此注明 borrowed Sx#y",
]);
console.log(`${sid} 会话完成`);
