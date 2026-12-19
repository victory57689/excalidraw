// S5 · 不用模型的纯规则基线（作业 §7 思路 5，下限对照组）
// 零模型、零网络、零依赖。所有规则参数暴露在 PLAN，可调可复现。
// 本文件只许 S5 会话修改。接口: run(items, {width, plan}) -> 排好版的 items。
export const PLAN = {
  name: "s5-rules-baseline",
  description: "纯规则基线（零模型零网络）",
  margin: 8,
  gap: 12,
  colGap: 10,
  pad: 6,
  lineHeight: 1.3,
  minBlockH: 34,
  peerCols: 2,
  peerThreshold: 4,
  font: { heading: 22, body: 15, code: 13, aside: 14 },
};

// ---- 文本测量（高度实算，不截字） ----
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
const blockHeight = (text, width, size, mono, plan) =>
  Math.max(
    plan.minBlockH,
    wrapLines(String(text), width - plan.pad * 2, size, mono).length *
      size *
      plan.lineHeight +
      plan.pad * 2,
  );

const STEP_RE = /^\s*第[一二三四五六七八九十\d]+步[：:，,、.]?\s*/;
const CHAIN_MARKS = "①②③④⑤⑥⑦⑧⑨⑩";
const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const snippet = (it) => {
  const s = oneLine(it.text ?? it.id);
  return s.length > 16 ? `${s.slice(0, 16)}…` : s;
};
const looksLikeOutput = (text) => {
  const lines = String(text).split("\n");
  return (
    /^\s*[A-Za-z_$][\w$]*\([^)]*\)\s*$/.test(lines[0] ?? "") &&
    lines.slice(1).some((l) => /^\s*[[{0-9]/.test(l))
  );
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

export async function run(items, { width = 375, plan = {} } = {}) {
  const P = { ...PLAN, ...plan, font: { ...PLAN.font, ...(plan.font ?? {}) } };
  const W = width;
  const fullW = W - 2 * P.margin;

  const arrows = items.filter((it) => it.type === "arrow");
  const nodes = items.filter((it) => it.type !== "arrow");
  const outDeg = new Map();
  for (const a of arrows) outDeg.set(a.from, (outDeg.get(a.from) ?? 0) + 1);

  // 规则2+4：note 沉底；其余按文档序（标题自然在首位）
  const stripLines = [];
  const main = [];
  for (const it of nodes) {
    if (it.type === "note") {
      stripLines.push(`· ${oneLine(it.text)}`);
      continue;
    }
    main.push({ ...it });
  }

  // 规则4：链盒编号 / 步骤文本编号
  let chainNo = 0;
  let stepNo = 0;
  for (const it of main) {
    if (
      it.type === "box" &&
      outDeg.has(it.id) &&
      !/^[①-⑩]|^[(（]?\d+[)）、.．]/.test(it.text)
    ) {
      it.text = `${CHAIN_MARKS[chainNo] ?? `${chainNo + 1}.`} ${it.text}`;
      chainNo += 1;
    }
    if (it.type === "text" && STEP_RE.test(it.text)) {
      stepNo += 1;
      it.text = `${stepNo}. ${it.text.replace(STEP_RE, "")}`;
    }
  }

  // 规则3：并列「点子」盒 → 两列网格（保持文档序成对）
  const peerish = (it) => it.type === "box" && /^(点子|方案|选项)/.test(it.text);
  const peers = main.filter(peerish);
  const peerIds = new Set(peers.map((p) => p.id));
  const ordered = [
    ...main.filter((it) => it.type === "heading"),
    ...main.filter((it) => it.type !== "heading"),
  ];

  const placed = [];
  let y = P.margin;
  let i = 0;
  while (i < ordered.length) {
    const it = ordered[i];
    // 连续 peer 组成网格段
    if (peerIds.has(it.id) && peers.length >= P.peerThreshold) {
      const run = [];
      while (i < ordered.length && peerIds.has(ordered[i].id)) {
        run.push(ordered[i]);
        i += 1;
      }
      const cols = Math.min(P.peerCols, run.length);
      const cellW = Math.floor((fullW - P.colGap * (cols - 1)) / cols);
      for (let r = 0; r < run.length; r += cols) {
        const row = run.slice(r, r + cols);
        const rowH = Math.max(
          ...row.map((p) => blockHeight(p.text, cellW, P.font.body, false, P)),
        );
        row.forEach((p, c) => {
          placed.push({
            ...p,
            x: P.margin + c * (cellW + P.colGap),
            y,
            width: cellW,
            height: rowH,
            fontSize: P.font.body,
          });
        });
        y += rowH + P.gap;
      }
      continue;
    }
    const size =
      it.type === "heading"
        ? P.font.heading
        : it.type === "code"
          ? P.font.code
          : P.font.body;
    const mono = it.type === "code";
    const h = blockHeight(it.text, fullW, size, mono, P);
    placed.push({
      ...it,
      x: P.margin,
      y,
      width: fullW,
      height: h,
      fontSize: size,
    });
    y += h + P.gap;
    i += 1;
  }

  // 规则5：箭头三态
  const orderIdx = new Map(placed.map((it, idx) => [it.id, idx]));
  const kept = [];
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
      stripLines.push(
        `${forward ? "⤳" : "↩"} ${a.label ? `${a.label} · ` : ""}「${snippet(f)}」→「${snippet(t)}」`,
      );
    } else {
      stripLines.push(`⤳ ${a.label ? `${a.label} · ` : ""}${a.from}→${a.to}`);
    }
  }

  // 规则2：带框备注横条（box 型，防 Excalidraw 拖拽）
  if (stripLines.length) {
    const text = ["备注", ...stripLines].join("\n");
    placed.push({
      id: "__s5_strip",
      type: "box",
      text,
      x: P.margin,
      y,
      width: fullW,
      height: blockHeight(text, fullW, P.font.aside, false, P),
      fontSize: P.font.aside,
    });
  }
  void looksLikeOutput;
  return [...placed, ...kept];
}
