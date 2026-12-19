// S1 · Jev 定角色 → 按角色定规则（作业 §7 思路 1）
// 用 Jev（@typesafe-ai/sdk，System One）对每块出选择/打分题，把块映射为
// title/concept/step/peer/code/output/aside 角色，再按角色规则排版。
// 本文件只许 S1 会话修改。接口: run(items, {width, plan, client}) -> 排好版的 items。
//
// Jev 用法：整块白板放进 state，同一个 systemOne 请求里给每块各问两道题
//（choice「blocks.<id> 是什么角色」+ score「在手机上多重要」），答案按白板
// 内容 hash 缓存。key 从 TYPESAFE_API_KEY 读（SDK 规范）；无 key 或未注入
// client 时用确定性本地 mock（按类型+箭头图启发式）。真实 Jev 待 key 验证。
import { createHash } from "node:crypto";
import { choice, score } from "@typesafe-ai/sdk";

export const PLAN = {
  name: "s1-jev-roles",
  description: "Jev 定角色→按角色定规则",
};

const ROLES = ["title", "concept", "step", "peer", "code", "output", "aside"];
const FONT = {
  title: 22,
  concept: 15,
  step: 15,
  peer: 15,
  code: 13,
  output: 13,
  aside: 14,
};
const MONO_ROLES = new Set(["code", "output"]);
const STEP_MARKS = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];
const STEP_RE = /^\s*(第[一二三四五六七八九十\d]+[步条个]|[(（]?\d+[)）、.．]|[①-⑩])/;

// ---- 文本测量：与 phone-lab/screenshot.mjs 同一套字符宽度估算，高度实算不截字 ----
const PAD = 6;
const LINE = 1.3;
const charW = (ch, size, mono) =>
  mono ? size * 0.62 : /[⺀-鿿豈-﫿＀-￯]/.test(ch) ? size : size * 0.56;

function wrapLines(text, maxW, size, mono) {
  const lines = [];
  for (const raw of String(text).split("\n")) {
    let line = "";
    let w = 0;
    for (const ch of raw) {
      const cw = charW(ch, size, mono);
      if (w + cw > maxW && line) {
        lines.push(line);
        line = ch;
        w = cw;
      } else {
        line += ch;
        w += cw;
      }
    }
    lines.push(line);
  }
  return lines;
}

const blockHeight = (text, width, size, mono) =>
  wrapLines(String(text), width - PAD * 2, size, mono).length * size * LINE +
  PAD * 2;

// ---- 角色分类 ----

const answerCache = new Map(); // 白板内容 hash -> Map<id, {role, importance, source}>

const boardHash = (items) =>
  createHash("sha1").update(JSON.stringify(items)).digest("hex");

async function defaultJevClient() {
  if (!process.env.TYPESAFE_API_KEY) return null; // 本机未配置，走 mock
  const { TypeSafeClient } = await import("@typesafe-ai/sdk");
  return new TypeSafeClient(); // apiKey 回落到 TYPESAFE_API_KEY
}

const sanitizeRole = (r) => (ROLES.includes(r) ? r : "concept");

async function classifyWithJev(items, client) {
  const key = boardHash(items);
  if (answerCache.has(key)) return answerCache.get(key);

  const nodes = items.filter((it) => it.type !== "arrow");
  const arrows = items.filter((it) => it.type === "arrow");
  const roleCriteria = {
    title: "文章/白板的主标题",
    concept: "需要通栏阅读的论述文字",
    step: "按先后顺序执行的流程中的一步",
    peer: "与其他条目平级并列的点子/方案",
    code: "需要等宽字体展示的源代码",
    output: "代码的运行结果或最终产物",
    aside: "便签/补充说明，可沉底收进备注",
  };
  const questions = {};
  for (const n of nodes) {
    questions[`blocks.${n.id}.role`] = choice(
      `白板条目 blocks.${n.id} 在手机上阅读时是什么角色?`,
      roleCriteria,
    );
    questions[`blocks.${n.id}.importance`] = score(
      `白板条目 blocks.${n.id} 在手机上有多重要?`,
      ["可以略过", "次要补充", "核心内容"],
    );
  }
  const { answers } = await client.systemOne({
    state: {
      task: "把一块语义化白板重排成 375px 宽的手机单列",
      blocks: nodes.map((n) => ({ id: n.id, type: n.type, text: n.text })),
      arrows: arrows.map((a) => ({
        id: a.id,
        from: a.from,
        to: a.to,
        label: a.label ?? null,
      })),
    },
    questions,
  });
  const result = new Map(
    nodes.map((n) => {
      const r = answers[`blocks.${n.id}.role`];
      const imp = answers[`blocks.${n.id}.importance`];
      return [
        n.id,
        {
          role: sanitizeRole(r?.choice),
          importance: Math.min(2, Math.max(0, Math.round(imp?.score ?? 1))),
          source: "jev",
        },
      ];
    }),
  );
  answerCache.set(key, result);
  return result;
}

const looksLikeOutput = (text) => {
  const lines = String(text).split("\n");
  return (
    /^\s*[A-Za-z_$][\w$]*\([^)]*\)\s*$/.test(lines[0] ?? "") &&
    lines.slice(1).some((l) => /^\s*[[{0-9]/.test(l))
  );
};

// 确定性本地 mock：无 Jev key 时的兜底（按类型 + 箭头图启发式）。
function mockClassify(items) {
  const nodes = items.filter((it) => it.type !== "arrow");
  const arrows = items.filter((it) => it.type === "arrow");
  const outDeg = new Map();
  const inDeg = new Map();
  for (const a of arrows) {
    outDeg.set(a.from, (outDeg.get(a.from) ?? 0) + 1);
    inDeg.set(a.to, (inDeg.get(a.to) ?? 0) + 1);
  }
  const boxCount = nodes.filter((n) => n.type === "box").length;
  const result = new Map();
  for (const n of nodes) {
    let role = "concept";
    let importance = 1;
    switch (n.type) {
      case "heading":
        role = "title";
        importance = 2;
        break;
      case "note":
        role = "aside";
        importance = 0;
        break;
      case "code":
        role = looksLikeOutput(n.text) ? "output" : "code";
        importance = 2;
        break;
      case "box": {
        const od = outDeg.get(n.id) ?? 0;
        const idg = inDeg.get(n.id) ?? 0;
        if (/^(点子|方案|选项)/.test(n.text) && boxCount >= 4) {
          role = "peer"; // 一群并列点子
        } else if (/复杂度|总结|小结|备注|注意|提示/.test(n.text)) {
          role = "aside"; // 总结式旁注
          importance = 0;
        } else if (od > 0) {
          role = "step"; // 箭头链的一环
        } else if (idg > 0) {
          role = "output"; // 箭头汇聚的产物（如「本周就做」）
        }
        break;
      }
      case "text":
      case "list":
      default:
        role = STEP_RE.test(n.text) ? "step" : "concept";
        break;
    }
    if (role === "step" || role === "code" || role === "output") {
      importance = Math.max(importance, 2);
    }
    result.set(n.id, { role, importance, source: "mock" });
  }
  return result;
}

// classifyRoles(items, { client }): client 可注入任意实现了 systemOne 的对象；
// 不传则 TYPESAFE_API_KEY 存在时用真实 Jev，否则用确定性本地 mock。
export async function classifyRoles(items, { client } = {}) {
  const jev = client ?? (await defaultJevClient());
  if (jev) {
    try {
      return await classifyWithJev(items, jev);
    } catch (err) {
      console.warn(
        `[s1] Jev 调用失败，回退本地 mock: ${err?.message ?? err}`,
      );
    }
  }
  return mockClassify(items);
}

// ---- 按角色排版 ----

const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const snippet = (it) => {
  const s = oneLine(it.text ?? it.id);
  return s.length > 16 ? `${s.slice(0, 16)}…` : s;
};

// 与 screenshot.mjs 相同的采样判定：中心连线是否穿过第三块（端点盒除外）。
function lineCrosses(boxes, from, to) {
  const p = { cx: from.x + from.width / 2, cy: from.y + from.height / 2 };
  const q = { cx: to.x + to.width / 2, cy: to.y + to.height / 2 };
  for (const r of boxes) {
    if (r.id === from.id || r.id === to.id) continue;
    for (let t = 0.08; t < 0.92; t += 0.02) {
      const x = p.cx + (q.cx - p.cx) * t;
      const y = p.cy + (q.cy - p.cy) * t;
      if (
        x > r.x + 2 &&
        x < r.x + r.width - 2 &&
        y > r.y + 2 &&
        y < r.y + r.height - 2
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function run(items, { width = 375, client } = {}) {
  const W = width;
  const M = 8;
  const GAP = 12;
  const COLGAP = 10;
  const fullW = W - 2 * M;

  const roles = await classifyRoles(items, { client });
  const arrows = items.filter((it) => it.type === "arrow");
  const nodes = items
    .filter((it) => it.type !== "arrow")
    .map((it, idx) => ({
      ...it,
      idx,
      ...(roles.get(it.id) ?? { role: "concept", importance: 1 }),
    }));

  const byRole = new Map(ROLES.map((r) => [r, []]));
  for (const n of nodes) byRole.get(n.role).push(n);
  const byDoc = (a, b) => a.idx - b.idx;
  const byImpDesc = (a, b) => b.importance - a.importance || a.idx - b.idx;
  const titles = byRole.get("title").slice().sort(byImpDesc);
  const concepts = byRole.get("concept").slice().sort(byDoc);
  const steps = byRole.get("step").slice().sort(byDoc);
  const peers = byRole.get("peer").slice().sort(byImpDesc);
  const codeOut = [...byRole.get("code"), ...byRole.get("output")].sort(byDoc);
  const asides = byRole.get("aside").slice().sort(byDoc);

  const main = [];
  let y = M;
  const place = (it, w, h, fontSize) => {
    main.push({ ...it, x: M, y, width: w, height: h, fontSize });
    y += h + GAP;
  };

  // title 置顶通栏
  for (const t of titles) {
    const s = FONT.title;
    place(t, fullW, blockHeight(t.text, fullW, s, false), s);
  }
  // concept 通栏
  for (const c of concepts) {
    const s = FONT.concept;
    place(c, fullW, blockHeight(c.text, fullW, s, false), s);
  }
  // step 按序编号通栏（已有「第一步」式编号的不再加）
  steps.forEach((st, i) => {
    const s = FONT.step;
    const text = STEP_RE.test(st.text)
      ? st.text
      : `${STEP_MARKS[i] ?? `${i + 1}.`} ${st.text}`;
    place({ ...st, text }, fullW, blockHeight(text, fullW, s, false), s);
  });
  // peer（≥4 个）两列网格，按重要度排前
  if (peers.length) {
    const s = FONT.peer;
    const cols = peers.length >= 4 ? 2 : 1;
    const cellW = cols === 2 ? Math.floor((fullW - COLGAP) / 2) : fullW;
    for (let r = 0; r < peers.length; r += cols) {
      const row = peers.slice(r, r + cols);
      const rowH = Math.max(
        ...row.map((p) => blockHeight(p.text, cellW, s, false)),
      );
      row.forEach((p, c) => {
        main.push({
          ...p,
          x: M + c * (cellW + COLGAP),
          y,
          width: cellW,
          height: rowH,
          fontSize: s,
        });
      });
      y += rowH + GAP;
    }
  }
  // code 通栏等宽、output 紧跟对应 code（doc 序即相邻）
  for (const c of codeOut) {
    const s = FONT[c.role];
    place(c, fullW, blockHeight(c.text, fullW, s, MONO_ROLES.has(c.role)), s);
  }

  // 箭头：只保留「正向且相邻且不穿框」的；其余转成备注里的 ↩/⤳ 中转行。
  const orderIdx = new Map(main.map((it, i) => [it.id, i]));
  const kept = [];
  const annotations = [];
  for (const a of arrows) {
    const fi = orderIdx.get(a.from);
    const ti = orderIdx.get(a.to);
    const f = fi == null ? null : main[fi];
    const t = ti == null ? null : main[ti];
    if (!f || !t) {
      const names = new Map(nodes.map((n) => [n.id, n]));
      const ff = f ?? names.get(a.from) ?? { id: a.from };
      const tt = t ?? names.get(a.to) ?? { id: a.to };
      annotations.push(`⤳ ${a.label ? `${a.label} · ` : ""}「${snippet(ff)}」→「${snippet(tt)}」`);
      continue;
    }
    const forward = ti > fi;
    if (forward && ti === fi + 1 && !lineCrosses(main, f, t)) {
      kept.push(a);
    } else {
      const mark = forward ? "⤳" : "↩";
      annotations.push(
        `${mark} ${a.label ? `${a.label} · ` : ""}「${snippet(f)}」→「${snippet(t)}」`,
      );
    }
  }

  // aside 沉底 + 箭头中转注解收进「备注」横条（带框，避免被 Excalidraw 拖到箭头上）
  if (asides.length || annotations.length) {
    const s = FONT.aside;
    const lines = ["备注"];
    for (const n of asides) lines.push(`· ${oneLine(n.text)}`);
    for (const an of annotations) lines.push(an);
    const text = lines.join("\n");
    main.push({
      id: "__s1_strip",
      type: "box",
      text,
      x: M,
      y,
      width: fullW,
      height: blockHeight(text, fullW, s, false),
      fontSize: s,
      role: "aside",
    });
  }

  return [...main, ...kept];
}
