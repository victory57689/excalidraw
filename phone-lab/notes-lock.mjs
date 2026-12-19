// notes.txt 并发保护（machine_busy 锁）
//
// 协议（作业 §7  notes.txt 并发写入安全）：
// - 任何人写 notes.txt 前必须先获得本锁；锁文件 phone-lab/.notes.lock 即 busy 标记，
//   内容为 JSON {sid, at, pid}。看到别人持锁且未过期 = machine_busy，退避重试。
// - 持锁者必须在 TTL（staleMs，默认 120s）内写完并释放；崩溃留下的过期锁可被抢占。
// - 记录本体一次 appendFileSync 写完（小文件单写是原子的），锁内只做这一件事。
//
// 用法（进程内）:
//   import { withNotesLock, appendRecord } from "./notes-lock.mjs";
//   await withNotesLock("S2", () => appendRecord({ sid: "S2", label: "jevRoles", kind: "finding", lines: [...] }));
// 用法（CLI，外部 agent）: 见 notes-append.mjs
import { appendFileSync, openSync, closeSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const NOTES_PATH = path.join(DIR, "notes.txt");
const LOCK_PATH = path.join(DIR, ".notes.lock");

export class NotesBusyError extends Error {
  constructor(holder, ageMs) {
    super(
      `machine_busy: notes.txt 锁被 ${holder?.sid ?? "unknown"} 持有 ${Math.round(ageMs / 1000)}s，` +
        `请退避后重试（记录一条只追加一次，绝不改写他人内容）`,
    );
    this.code = "notes_busy";
  }
}

const readHolder = () => {
  try {
    return JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
};

/**
 * 获得排他锁后执行 fn。拿不到锁时按 machine_busy 语义退避，
 * 超过 waitMs 抛 NotesBusyError。fn 必须短小：只做一次 notes.txt 追加。
 */
export const withNotesLock = async (
  sid,
  fn,
  { staleMs = 120_000, waitMs = 15_000 } = {},
) => {
  const started = Date.now();
  // 200~350ms 抖动退避，避免多个会话同拍竞争
  const backoff = () =>
    new Promise((resolve) => setTimeout(resolve, 200 + Math.random() * 150));

  for (;;) {
    let fd;
    try {
      fd = openSync(LOCK_PATH, "wx");
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const holder = readHolder();
      const ageMs = holder?.at ? Date.now() - holder.at : staleMs + 1;
      if (ageMs > staleMs) {
        try {
          unlinkSync(LOCK_PATH); // 抢占崩溃会话留下的过期锁
        } catch {
          // 被别的抢占者先拿走，下一轮重试
        }
        await backoff();
        continue;
      }
      if (Date.now() - started > waitMs) {
        throw new NotesBusyError(holder, ageMs);
      }
      await backoff();
      continue;
    }

    try {
      writeSync(fd, JSON.stringify({ sid, at: Date.now(), pid: process.pid }));
      closeSync(fd);
      return await fn();
    } finally {
      try {
        const holder = readHolder();
        if (!holder || holder.sid === sid) unlinkSync(LOCK_PATH);
      } catch {
        // 锁已被抢占者拿走则不再释放
      }
    }
  }
};

const nextSeq = (sid) => {
  let text = "";
  try {
    text = readFileSync(NOTES_PATH, "utf8");
  } catch {
    return 1;
  }
  const re = new RegExp(`\\] ${sid} \\S+ \\S+ #(\\d+)`, "g");
  let max = 0;
  for (const m of text.matchAll(re)) max = Math.max(max, Number(m[1]));
  return max + 1;
};

/**
 * 追加一条记录（调用方必须先持锁）。单条记录 = 一行抬头 + 最多 8 行正文，
 * 一次 write 完成。时间一律 date -u（ISO）。
 */
export const appendRecord = ({ sid, label, kind, lines }) => {
  const body = (Array.isArray(lines) ? lines : [String(lines)])
    .map((line) => String(line).replace(/\r?\n/g, " "))
    .slice(0, 8);
  if (!body.length || !body[0].trim()) {
    throw new Error("记录正文不能为空");
  }
  const seq = nextSeq(sid);
  const at = new Date().toISOString();
  const record = [`[${at}] ${sid} ${label} ${kind} #${seq}`, ...body, ""].join("\n");
  appendFileSync(NOTES_PATH, record, "utf8");
  return { seq, record };
};
