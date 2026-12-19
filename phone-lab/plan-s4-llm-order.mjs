// S4 · 让聊天模型决定顺序（作业 §7 思路 4）
// 把每块压成一行（id+type+前 40 字）发给 OpenAI 兼容聊天模型，请它只回 JSON：
// 手机阅读顺序 order + 应视觉相邻的组 groups；几何落位和箭头降级由本地规则做。
// 模型配置与环境变量沿用 api/chat.ts 约定；无 key / 超时 / JSON 不合法时
// 回退确定性启发式。本文件只许 S4 会话修改。
export const PLAN = {
  name: "s4-llm-order",
  description: "聊天模型决定顺序（本地兜底）",
};

// ---- 模型配置（与 api/chat.ts getModelConfig 同一链） ----
export function getModelConfig() {
  const apiKey =
    process.env.CHAT_MODEL_API_KEY ??
    process.env.LLM_API_KEY ??
    process.env.OPENAI_API_KEY ??
    process.env.DEEPSEEK_API_KEY ??
    process.env.KIMI_API_KEY;
  if (!apiKey) return null;
  return {
    apiKey,
    baseUrl: (
      process.env.CHAT_MODEL_BASE_URL ?? "https://api.deepseek.com/v1"
    ).replace(/\/+$/, ""),
    model: process.env.CHAT_MODEL ?? "deepseek-chat",
  };
}

const compact = (it) => {
  const t = String(it.text ?? "").replace(/\s+/g, " ").trim();
  return `${it.id} ${it.type} ${t.length > 40 ? `${t.slice(0, 40)}…` : t}`;
};

// 从模型回复里抠第一个 JSON 对象并解析；失败抛错（交给回退）。
export function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("回复里没有 JSON 对象");
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(parsed.order)) throw new Error("JSON 缺 order 数组");
  return parsed;
}

export async function askModelForOrder(items, { config, timeoutMs = 8000 } = {}) {
  const cfg = config ?? getModelConfig();
  if (!cfg) throw new Error("未配置模型 API Key");
  const nodes = items.filter((it) => it.type !== "arrow");
  const arrows = items.filter((it) => it.type === "arrow");
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "你是白板排版助手。只输出 JSON，不要输出任何其他文字。",
        },
        {
          role: "user",
          content: [
            "把下面这块白板排成 375px 宽的手机单列。输出 JSON：",
            '{"order": ["<按手机阅读顺序排列的所有块 id>"],',
            ' "groups": [["<应视觉紧邻的块 id 组>", "..."]]}',
            "规则：标题最先；讲解步骤按先后；讲解文字和它对应的代码块要同组紧邻；",
            "并排的点子块保持相邻；便签最后。只能用给定 id。",
            "",
            "blocks:",
            ...nodes.map(compact),
            "",
            "arrows:",
            ...arrows.map(
              (a) => `${a.id}: ${a.from} -> ${a.to}${a.label ? ` (${a.label})` : ""}`,
            ),
          ].join("\n"),
        },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`模型返回 ${res.status}`);
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("模型空回复");
  return extractJson(content);
}

// 确定性回退：标题 → 步骤 → 正文 → 盒子 → 代码 → 输出 → 便签（同优先级保持文档序）
export function heuristicOrder(items) {
  const prio = (it) => {
    if (it.type === "heading") return 0;
    if (it.type === "text" && /^\s*第[一二三四五六七八九十\d]+步/.test(it.text ?? ""))
      return 1;
    if (it.type === "text" || it.type === "list") return 2;
    if (it.type === "box") return 3;
    if (it.type === "code") return 4;
    if (it.type === "note") return 6;
    return 5;
  };
  return items
    .filter((it) => it.type !== "arrow")
    .map((it, idx) => ({ it, idx, p: prio(it) }))
    .sort((a, b) => a.p - b.p || a.idx - b.idx)
    .map((x) => x.it.id);
}

// ---- 几何与箭头（本地规则） ----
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
const STEP_RE = /^\s*第[一二三四五六七八九十\d]+步[：:，,、.]?\s*/;
const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const snippet = (it) => {
  const s = oneLine(it.text ?? it.id);
  return s.length > 16 ? `${s.slice(0, 16)}…` : s;
};
const FONT = { heading: 22, body: 15, code: 13, aside: 14 };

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

export async function run(items, { width = 375, model } = {}) {
  const W = width;
  const M = 8;
  const GAP = 12;
  const HALF = 6;
  const fullW = W - 2 * M;

  let decision;
  try {
    decision = await askModelForOrder(items, { config: model });
  } catch (err) {
    console.warn(`[s4] 模型不可用，回退启发式: ${err?.message ?? err}`);
    decision = { order: heuristicOrder(items), groups: [] };
  }
  const order = decision.order.filter((id) =>
    items.some((it) => it.id === id && it.type !== "arrow"),
  );
  for (const it of items) {
    if (it.type !== "arrow" && !order.includes(it.id)) order.push(it.id);
  }
  const groupOf = new Map();
  for (const g of decision.groups ?? []) {
    if (!Array.isArray(g)) continue;
    for (const id of g) groupOf.set(id, g.join("|"));
  }

  const byId = new Map(items.map((it) => [it.id, it]));
  const placed = [];
  let y = M;
  let prevGroup = null;
  for (const id of order) {
    const it = byId.get(id);
    if (!it || it.type === "arrow" || it.type === "note") continue;
    const size =
      it.type === "heading" ? FONT.heading : it.type === "code" ? FONT.code : FONT.body;
    const mono = it.type === "code";
    let text = it.text ?? "";
    if (it.type === "text" && STEP_RE.test(text)) {
      text = text.replace(STEP_RE, "");
    }
    const h = blockHeight(text, fullW, size, mono);
    const g = groupOf.get(id) ?? null;
    if (prevGroup && g && g === prevGroup) y -= GAP - HALF; // 同组紧邻
    placed.push({ ...it, text, x: M, y, width: fullW, height: h, fontSize: size });
    y += h + GAP;
    prevGroup = g;
  }

  // 箭头：正向+相邻+不穿框才保留，其余进备注横条
  const orderIdx = new Map(placed.map((it, i) => [it.id, i]));
  const kept = [];
  const annotations = [];
  for (const a of items.filter((it) => it.type === "arrow")) {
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
      annotations.push(
        `${forward ? "⤳" : "↩"} ${a.label ? `${a.label} · ` : ""}「${snippet(f)}」→「${snippet(t)}」`,
      );
    } else {
      annotations.push(`⤳ ${a.label ? `${a.label} · ` : ""}${a.from}→${a.to}`);
    }
  }
  const asides = items.filter((it) => it.type === "note");
  const stripLines = [
    ...asides.map((n) => `· ${oneLine(n.text)}`),
    ...annotations,
  ];
  if (stripLines.length) {
    const text = ["备注", ...stripLines].join("\n");
    placed.push({
      id: "__s4_strip",
      type: "box",
      text,
      x: M,
      y,
      width: fullW,
      height: blockHeight(text, fullW, FONT.aside),
      fontSize: FONT.aside,
    });
  }
  return [...placed, ...kept];
}
