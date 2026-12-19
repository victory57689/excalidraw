#!/usr/bin/env node
// notes.txt 安全追加 CLI（供外部 agent / 人工会话调用）。
//
//   node phone-lab/notes-append.mjs --sid S2 --label jevRoles --kind finding --body "第一行" "第二行"
//   echo "正文" | node phone-lab/notes-append.mjs --sid S2 --kind finding
//
// 规则（作业 §7）：
// - 只追加，不改写、不删除别人的内容；每条记录一次写完（锁内单写）。
// - 持锁超 15s 仍拿不到 → 打印 machine_busy 原因并以退出码 3 结束，调用方退避重试。
// - kind: finding | reply | result | summary；正文最多 8 行。
import { withNotesLock, appendRecord, NOTES_PATH } from "./notes-lock.mjs";

const argv = process.argv.slice(2);
const args = { bodyLines: [] };
for (let i = 0; i < argv.length; i++) {
  const key = argv[i];
  if (key === "--body") {
    while (argv[i + 1] && !argv[i + 1].startsWith("--")) args.bodyLines.push(argv[++i]);
  } else if (key === "--sid" || key === "--label" || key === "--kind") {
    args[key.slice(2)] = argv[++i];
  } else if (key === "--help") {
    console.log("用法: notes-append.mjs --sid S2 [--label jevRoles] --kind finding --body 行1 [行2 ...]");
    console.log("  或: echo 正文 | notes-append.mjs --sid S2 --kind finding");
    process.exit(0);
  }
}

const LABELS = {
  S1: "jevRoles",
  S2: "jevTemplate",
  S3: "readingPage",
  S4: "llmOrder",
  S5: "rulesBaseline",
};

const sid = args.sid ?? "";
if (!/^S[1-5]$/.test(sid)) {
  console.error("--sid 必须是 S1..S5 之一");
  process.exit(2);
}
const kind = args.kind ?? "finding";
if (!/^(finding|reply|result|summary)$/.test(kind)) {
  console.error("--kind 必须是 finding | reply | result | summary");
  process.exit(2);
}

let lines = args.bodyLines;
if (!lines.length && !process.stdin.isTTY) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/).filter((l) => l.trim());
}
if (!lines.length) {
  console.error("正文不能为空（--body 或 stdin）");
  process.exit(2);
}

try {
  const result = await withNotesLock(sid, () =>
    appendRecord({ sid, label: args.label ?? LABELS[sid], kind, lines }),
  );
  console.log(`已追加 ${NOTES_PATH} → ${sid} ${kind} #${result.seq}`);
} catch (error) {
  if (error?.code === "notes_busy") {
    console.error(error.message);
    process.exit(3); // machine_busy：调用方退避后重试
  }
  throw error;
}
