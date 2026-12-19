// S2 · Jev 看整板形状 → 选整板模板（作业 §7 思路 2）
// 把整块白板 state 放进一个 systemOne 请求，让 Jev 选整板模板
//（flow 流程主导 / document 文章主导 / grid 并列卡片主导 / reading 讲解主导），
// 模板内是确定性几何规则；回环箭头一律改文字。本文件只许 S2 会话修改。
// 接口: run(items, {width, plan, client}) -> 排好版的 items。
// Jev key 从 TYPESAFE_API_KEY 读（SDK 规范）；无 key 用确定性 mock，真实 Jev 待 key 复测。
import { createHash } from "node:crypto";
import { choice } from "@typesafe-ai/sdk";

export const PLAN = {
  name: "s2-jev-template",
  description: "Jev 看整板→选模板",
  templates: ["flow", "document", "grid", "reading"],
};

// ---- 文本测量（与截图脚本同规则：高度实算不截字） ----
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

const STEP_RE = /^\s*(第[一二三四五六七八九十\d]+[步条个]|[(（]?\d+[)）、.．]|[①-⑩])/;
const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const snippet = (it) => {
  const s = oneLine(it.text ?? it.id);
  return s.length > 16 ? `${s.slice(0, 16)}…` : s;
};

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

// ---- 模板选择 ----
const answerCache = new Map(); // 白板 hash -> 模板名
const boardHash = (items) =>
  createHash("sha1").update(JSON.stringify(items)).digest("hex");

const TEMPLATE_INFO = {
  flow: "流程图主导：盒子按箭头链垂直主链，段落作引言",
  document: "文章主导：标题+段落阅读流，图元作插图",
  grid: "并列卡片主导：平级点子两列网格，便签沉底",
  reading: "讲解步骤主导：编号步骤卡 + 代码/输出紧邻",
};

async function defaultJevClient() {
  if (!process.env.TYPESAFE_API_KEY) return null;
  const { TypeSafeClient } = await import("@typesafe-ai/sdk");
  return new TypeSafeClient();
}

async function pickWithJev(items, client) {
  const key = boardHash(items);
  if (answerCache.has(key)) return answerCache.get(key);
  const { answers } = await client.systemOne({
    state: {
      task: "把一块语义化白板重排成 375px 宽的手机单列，先选整板模板",
      blocks: items
        .filter((it) => it.type !== "arrow")
        .map((n) => ({ id: n.id, type: n.type, text: oneLine(n.text) })),
      arrows: items
        .filter((it) => it.type === "arrow")
        .map((a) => ({ id: a.id, from: a.from, to: a.to, label: a.label ?? null })),
    },
    questions: {
      template: choice("这块白板在手机上最适合哪种整板模板?", TEMPLATE_INFO),
    },
  });
  const picked = answers.template?.choice;
  const template = TEMPLATE_INFO[picked] ? picked : "document";
  answerCache.set(key, template);
  return template;
}

// 确定性 mock：无 Jev key 的兜底（按类型与箭头图启发式）。
function pickWithHeuristics(items) {
  const nodes = items.filter((it) => it.type !== "arrow");
  const arrows = items.filter((it) => it.type === "arrow");
  const boxes = nodes.filter((n) => n.type === "box");
  const peerish =
    boxes.filter(
      (b) => /^(点子|方案|选项)/.test(b.text) && !arrows.some((a) => a.from === b.id),
    ).length >= 4;
  const stepish = nodes.filter(
    (n) => n.type === "text" && STEP_RE.test(n.text ?? ""),
  ).length;
  const hasCode = nodes.some((n) => n.type === "code");
  const chainedBoxes = boxes.filter((b) =>
    arrows.some((a) => a.from === b.id),
  ).length;
  if (hasCode && stepish >= 2) return "reading";
  if (peerish) return "grid";
  if (chainedBoxes >= 2) return "flow";
  return "document";
}

export async function pickTemplate(items, { client } = {}) {
  const jev = client ?? (await defaultJevClient());
  if (jev) {
    try {
      return await pickWithJev(items, jev);
    } catch (err) {
      console.warn(`[s2] Jev 调用失败，回退启发式: ${err?.message ?? err}`);
    }
  }
  return pickWithHeuristics(items);
}

// ---- 分组（模板内的确定性规则共用） ----
function groupNodes(items) {
  const arrows = items.filter((it) => it.type === "arrow");
  const outDeg = new Map();
  const inDeg = new Map();
  for (const a of arrows) {
    outDeg.set(a.from, (outDeg.get(a.from) ?? 0) + 1);
    inDeg.set(a.to, (inDeg.get(a.to) ?? 0) + 1);
  }
  const looksLikeOutput = (text) => {
    const lines = String(text).split("\n");
    return (
      /^\s*[A-Za-z_$][\w$]*\([^)]*\)\s*$/.test(lines[0] ?? "") &&
      lines.slice(1).some((l) => /^\s*[[{0-9]/.test(l))
    );
  };
  const groups = {
    title: [],
    concept: [],
    step: [],
    peer: [],
    code: [],
    output: [],
    box: [],
    aside: [],
  };
  const boxCount = items.filter((n) => n.type === "box").length;
  items
    .filter((it) => it.type !== "arrow")
    .forEach((n, idx) => {
      const g = { ...n, idx };
      if (n.type === "heading") groups.title.push(g);
      else if (n.type === "note") groups.aside.push(g);
      else if (n.type === "code")
        (looksLikeOutput(n.text) ? groups.output : groups.code).push(g);
      else if (n.type === "box") {
        if (/^(点子|方案|选项)/.test(n.text) && boxCount >= 4) groups.peer.push(g);
        else if (/复杂度|总结|小结|备注|注意|提示/.test(n.text)) groups.aside.push(g);
        else groups.box.push(g);
      } else if (n.type === "text" && STEP_RE.test(n.text)) groups.step.push(g);
      else groups.concept.push(g);
    });
  void outDeg;
  void inDeg;
  return { groups, arrows };
}

// 盒子按箭头链拓扑排序（未入链的按文档序跟在后面）
function chainOrder(boxes, arrows) {
  const byFrom = new Map();
  for (const a of arrows) {
    if (!byFrom.has(a.from)) byFrom.set(a.from, []);
    byFrom.get(a.from).push(a.to);
  }
  const placed = new Set();
  const order = [];
  const start = boxes.find(
    (b) => !arrows.some((a) => a.to === b.id) && byFrom.has(b.id),
  );
  let cur = start ?? boxes[0];
  while (cur && !placed.has(cur.id)) {
    order.push(cur);
    placed.add(cur.id);
    const nxt = (byFrom.get(cur.id) ?? []).map((id) =>
      boxes.find((b) => b.id === id),
    ).find(Boolean);
    cur = nxt && !placed.has(nxt.id) ? nxt : null;
  }
  for (const b of boxes) if (!placed.has(b.id)) order.push(b);
  return order;
}

const FONT = { title: 22, body: 15, code: 13, aside: 14 };

// ---- 模板渲染器：输入 groups+arrows，输出定位数组 ----
function layoutFlow({ groups, arrows }, W) {
  const M = 8;
  const GAP = 12;
  const fullW = W - 2 * M;
  const out = [];
  let y = M;
  const place = (it, text, h, s, mono = false) => {
    out.push({ ...it, text, x: M, y, width: fullW, height: h, fontSize: s });
    y += h + GAP;
  };
  for (const t of groups.title)
    place(t, t.text, blockHeight(t.text, fullW, FONT.title), FONT.title);
  for (const c of groups.concept)
    place(c, c.text, blockHeight(c.text, fullW, FONT.body), FONT.body);
  // 流程主导：盒子主链（含 step 混排按链序）
  const chain = chainOrder(groups.box, arrows);
  chain.forEach((b, i) => {
    const text = /[①-⑩]|^[(（]?\d+[)）、.．]/.test(b.text)
      ? b.text
      : `${"①②③④⑤⑥⑦⑧⑨⑩"[i] ?? `${i + 1}.`} ${b.text}`;
    place(b, text, blockHeight(text, fullW, FONT.body), FONT.body);
  });
  for (const c of groups.step)
    place(c, c.text, blockHeight(c.text, fullW, FONT.body), FONT.body);
  return { placed: out, arrows };
}

function layoutDocument({ groups, arrows }, W) {
  const M = 8;
  const GAP = 12;
  const fullW = W - 2 * M;
  const out = [];
  let y = M;
  const place = (it, text, h, s, mono = false) => {
    out.push({ ...it, text, x: M, y, width: fullW, height: h, fontSize: s });
    y += h + GAP;
  };
  for (const t of groups.title)
    place(t, t.text, blockHeight(t.text, fullW, FONT.title), FONT.title);
  // 文章主导：concept 与 step 按文档序交错
  const mixed = [...groups.concept, ...groups.step].sort((a, b) => a.idx - b.idx);
  let stepNo = 0;
  for (const c of mixed) {
    let text = c.text;
    if (groups.step.includes(c) && !STEP_RE.test(text)) {
      stepNo += 1;
      text = `${stepNo}. ${text}`;
    }
    place(c, text, blockHeight(text, fullW, FONT.body), FONT.body);
  }
  for (const b of groups.box)
    place(b, b.text, blockHeight(b.text, fullW, FONT.body), FONT.body);
  return { placed: out, arrows };
}

function layoutGrid({ groups, arrows }, W) {
  const M = 8;
  const GAP = 12;
  const COLGAP = 10;
  const fullW = W - 2 * M;
  const out = [];
  let y = M;
  const place = (it, text, h, s, mono = false, w = fullW, x = M) => {
    out.push({ ...it, text, x, y, width: w, height: h, fontSize: s });
    y += h + GAP;
  };
  for (const t of groups.title)
    place(t, t.text, blockHeight(t.text, fullW, FONT.title), FONT.title);
  for (const c of groups.concept)
    place(c, c.text, blockHeight(c.text, fullW, FONT.body), FONT.body);
  // 并列主导：peer 两列网格，其余盒子全宽跟在网格后
  const peers = groups.peer;
  if (peers.length) {
    const cols = peers.length >= 4 ? 2 : 1;
    const cellW = cols === 2 ? Math.floor((fullW - COLGAP) / 2) : fullW;
    for (let r = 0; r < peers.length; r += cols) {
      const row = peers.slice(r, r + cols);
      const rowH = Math.max(
        ...row.map((p) => blockHeight(p.text, cellW, FONT.body)),
      );
      row.forEach((p, c) => {
        out.push({
          ...p,
          x: M + c * (cellW + COLGAP),
          y,
          width: cellW,
          height: rowH,
          fontSize: FONT.body,
        });
      });
      y += rowH + GAP;
    }
  }
  for (const b of groups.box)
    place(b, b.text, blockHeight(b.text, fullW, FONT.body), FONT.body);
  return { placed: out, arrows };
}

function layoutReading({ groups, arrows }, W) {
  const M = 8;
  const GAP = 12;
  const HALF = 6;
  const fullW = W - 2 * M;
  const out = [];
  let y = M;
  const place = (it, text, h, s, mono = false, w = fullW, gapAfter = GAP) => {
    out.push({ ...it, text, x: M, y, width: w, height: h, fontSize: s });
    y += h + gapAfter;
  };
  for (const t of groups.title)
    place(t, t.text, blockHeight(t.text, fullW, FONT.title), FONT.title);
  // 讲解主导：步骤编号卡（gap 减半，像一张卡）
  let stepNo = 0;
  for (const s of groups.step) {
    let text = s.text;
    const m = text.match(/^\s*第([一二三四五六七八九十\d]+)步\s*/);
    if (m) {
      stepNo += 1;
      text = `${stepNo}. ${text.slice(m[0].length)}`;
    } else if (!STEP_RE.test(text)) {
      stepNo += 1;
      text = `${stepNo}. ${text}`;
    }
    place(s, text, blockHeight(text, fullW, FONT.body), FONT.body, false, fullW, HALF);
  }
  for (const c of groups.code)
    place(c, c.text, blockHeight(c.text, fullW, FONT.code, true), FONT.code, true);
  for (const o of groups.output)
    place(o, o.text, blockHeight(o.text, fullW, FONT.code, true), FONT.code, true);
  for (const b of groups.box)
    place(b, b.text, blockHeight(b.text, fullW, FONT.body), FONT.body);
  return { placed: out, arrows };
}

const RENDERERS = {
  flow: layoutFlow,
  document: layoutDocument,
  grid: layoutGrid,
  reading: layoutReading,
};

export async function run(items, { width = 375, client, template } = {}) {
  const W = width;
  const grouped = groupNodes(items);
  const picked = template ?? (await pickTemplate(items, { client }));
  const renderer = RENDERERS[picked] ?? layoutDocument;
  const { placed, arrows } = renderer(grouped, W);

  // 箭头：只保留「正向 + 相邻 + 不穿框」，其余进备注（带框横条，防 Excalidraw 拖拽）
  const orderIdx = new Map(placed.map((it, i) => [it.id, i]));
  const kept = [];
  const annotations = [];
  for (const a of arrows) {
    const fi = orderIdx.get(a.from);
    const ti = orderIdx.get(a.to);
    const f = fi == null ? null : placed[fi];
    const t = ti == null ? null : placed[ti];
    if (f && t) {
      const forward = ti > fi;
      if (forward && ti === fi + 1 && !lineCrosses(placed, f, t)) {
        kept.push(a);
        continue;
      }
      const mark = forward ? "⤳" : "↩";
      annotations.push(
        `${mark} ${a.label ? `${a.label} · ` : ""}「${snippet(f)}」→「${snippet(t)}」`,
      );
    } else {
      annotations.push(`⤳ ${a.label ? `${a.label} · ` : ""}${a.from}→${a.to}`);
    }
  }
  const stripLines = [];
  for (const n of grouped.groups.aside) stripLines.push(`· ${oneLine(n.text)}`);
  stripLines.push(...annotations);
  const M = 8;
  const fullW = W - 2 * M;
  if (stripLines.length) {
    const text = ["备注", ...stripLines].join("\n");
    placed.push({
      id: "__s2_strip",
      type: "box",
      text,
      x: M,
      y: placed.length
        ? Math.max(...placed.map((p) => p.y + p.height)) + 12
        : M,
      width: fullW,
      height: blockHeight(text, fullW, FONT.aside),
      fontSize: FONT.aside,
      template: picked,
    });
  }
  return [...placed, ...kept];
}
