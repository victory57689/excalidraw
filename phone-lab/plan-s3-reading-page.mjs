// S3 · 卡片 + 编号步骤的阅读页（作业 §7 思路 3：也可以是组件、不用画布）
// run() 把条目排成手机阅读卡序列（步骤自动编号、代码等宽、便签沉底），
// 箭头不画线：全部转成目标卡片上的「⤳/↩ 来自…」批注行，所以永不穿框。
// 阅读页视觉证明由 phone-lab/scratch/s3/build-page.mjs 生成
// （与本文件的 run() 共用同一排版结果）。本文件只许 S3 会话修改。
export const PLAN = {
  name: "s3-reading-page",
  description: "卡片编号步骤阅读页（箭头全部转批注）",
  page: "phone-lab/scratch/s3/reading-page.html",
};

const PAD = 8;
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

const STEP_RE = /^\s*第[一二三四五六七八九十\d]+步[：:，,、.]?\s*/;
const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const snippet = (it) => {
  const s = oneLine(it.text ?? it.id);
  return s.length > 16 ? `${s.slice(0, 16)}…` : s;
};
const FONT = { heading: 21, body: 15, code: 13, aside: 14 };

export async function run(items, { width = 375 } = {}) {
  const W = width;
  const M = 8;
  const GAP = 10;
  const CARDGAP = 6; // 卡内紧凑、卡间留呼吸
  const fullW = W - 2 * M;

  const arrows = items.filter((it) => it.type === "arrow");
  const byId = new Map(items.filter((it) => it.type !== "arrow").map((n) => [n.id, n]));

  // 箭头 → 目标卡片上的批注行（阅读页不画连线）
  const notesOn = new Map();
  for (const a of arrows) {
    const f = byId.get(a.from);
    const t = byId.get(a.to);
    if (!t) continue;
    const lines = notesOn.get(t.id) ?? [];
    lines.push(`⤳ ${a.label ? `${a.label} · ` : ""}来自「${snippet(f ?? { id: a.from })}」`);
    notesOn.set(t.id, lines);
  }

  let stepNo = 0;
  const cards = [];
  const strip = [];
  for (const it of items) {
    if (it.type === "arrow") continue;
    let text = it.text ?? "";
    let size = FONT.body;
    let mono = false;
    let kind = "card";
    if (it.type === "heading") {
      size = FONT.heading;
      kind = "title";
    } else if (it.type === "code") {
      size = FONT.code;
      mono = true;
      kind = "code";
    } else if (it.type === "note") {
      strip.push(`· ${oneLine(text)}`);
      continue;
    } else if (it.type === "text" && STEP_RE.test(text)) {
      stepNo += 1;
      text = `${stepNo}. ${text.replace(STEP_RE, "")}`;
      kind = "step";
    } else if (it.type === "text") {
      // 普通段落检查是否被 STEP_RE 之外的编号开头
      const m = text.match(/^\s*(\d+)[.、]\s*/);
      if (m) {
        stepNo = Math.max(stepNo, Number(m[1]));
        kind = "step";
      }
    }
    const extra = notesOn.get(it.id) ?? [];
    if (extra.length) text = [text, ...extra].join("\n");
    cards.push({ ...it, text, size, mono, kind });
  }
  if (strip.length) {
    cards.push({
      id: "__s3_strip",
      type: "box",
      text: ["备注", ...strip].join("\n"),
      size: FONT.aside,
      mono: false,
      kind: "aside",
    });
  }

  let y = M;
  return cards.map((c) => {
    const h = blockHeight(c.text, fullW, c.size, c.mono);
    const placed = {
      ...c,
      x: M,
      y,
      width: fullW,
      height: h,
      fontSize: c.size,
    };
    y += h + (c.kind === "aside" ? GAP : CARDGAP);
    return placed;
  });
}
