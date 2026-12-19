// 共用截图/自检脚本：把某个方案对某块白板的输出渲染成 SVG，并做客观检查。
// 用法: node phone-lab/screenshot.mjs <方案.mjs> <白板.json> [宽度=375] [输出.svg]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";

const [, , planFile, boardFile, widthArg, outArg] = process.argv;
const WIDTH = Number(widthArg ?? 375) || 375;

if (!planFile || !boardFile) {
  console.error(
    "用法: node phone-lab/screenshot.mjs <方案.mjs> <白板.json> [宽度=375] [输出.svg]",
  );
  process.exit(2);
}

const board = JSON.parse(readFileSync(boardFile, "utf8"));
const mod = await import(pathToFileURL(resolve(planFile)).href);
if (typeof mod.run !== "function") {
  console.error(`${planFile} 没有导出 run(items, opts)`);
  process.exit(2);
}

const startedAt = Date.now();
const items = await mod.run(structuredClone(board.items), {
  width: WIDTH,
  plan: mod.PLAN ?? {},
});
const elapsedMs = Date.now() - startedAt;

const warnings = [];
const warn = (msg) => warnings.push(msg);
const isArrow = (it) => it.type === "arrow";
const nodes = items.filter((it) => !isArrow(it));
const arrows = items.filter(isArrow);
const byId = new Map(nodes.map((it) => [it.id, it]));

// ---- 客观检查 ----
for (const it of nodes) {
  for (const k of ["x", "y", "width", "height"]) {
    if (typeof it[k] !== "number" || Number.isNaN(it[k])) {
      warn(`${it.id}: 缺少数值几何 ${k}`);
    }
  }
  if (typeof it.x === "number") {
    if (it.x < 0) warn(`${it.id}: x=${it.x} 左越界`);
    if (it.x + it.width > WIDTH) {
      warn(`${it.id}: 右越界 (x+width=${it.x + it.width} > ${WIDTH})`);
    }
  }
}
for (let i = 0; i < nodes.length; i++) {
  for (let j = i + 1; j < nodes.length; j++) {
    const a = nodes[i];
    const b = nodes[j];
    const ox =
      Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const oy =
      Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    if (ox > 2 && oy > 2) warn(`${a.id} 与 ${b.id} 重叠 ${ox}x${oy}px`);
  }
}
const center = (it) => ({ cx: it.x + it.width / 2, cy: it.y + it.height / 2 });
const segHitsRect = (p, q, r, pad = 2) => {
  // 粗采样 40 点判断线段是否穿过矩形（端点所属盒除外）
  for (let t = 0.08; t < 0.92; t += 0.02) {
    const x = p.cx + (q.cx - p.cx) * t;
    const y = p.cy + (q.cy - p.cy) * t;
    if (
      x > r.x + pad &&
      x < r.x + r.width - pad &&
      y > r.y + pad &&
      y < r.y + r.height - pad
    ) {
      return true;
    }
  }
  return false;
};
for (const a of arrows) {
  const from = byId.get(a.from);
  const to = byId.get(a.to);
  if (!from || !to) {
    warn(`${a.id}: 箭头 ${a.from}→${a.to} 有悬空端点`);
    continue;
  }
  const p = center(from);
  const q = center(to);
  for (const n of nodes) {
    if (n.id === a.from || n.id === a.to) continue;
    if (segHitsRect(p, q, n)) warn(`${a.id}: 穿过 ${n.id}`);
  }
}

// ---- 渲染 SVG ----
const FONT = {
  heading: { size: 22, weight: 700 },
  text: { size: 15, weight: 400 },
  list: { size: 15, weight: 400 },
  note: { size: 14, weight: 400 },
  box: { size: 15, weight: 600 },
  code: { size: 13, weight: 400, mono: true },
};
const STYLE = {
  heading: { bg: "transparent", stroke: "transparent", color: "#1e1e1e" },
  text: { bg: "transparent", stroke: "transparent", color: "#343a40" },
  list: { bg: "transparent", stroke: "transparent", color: "#343a40" },
  note: { bg: "#fff3bf", stroke: "#f08c00", color: "#5f3dc4" },
  box: { bg: "#e7f5ff", stroke: "#1971c2", color: "#1864ab" },
  code: { bg: "#f1f3f5", stroke: "#adb5bd", color: "#212529" },
};
const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const charW = (ch, size, mono) =>
  mono ? size * 0.62 : /[⺀-鿿豈-﫿＀-￯]/.test(ch) ? size : size * 0.56;
const wrap = (text, maxW, size, mono) => {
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
};

const body = [];
const pad = 6;
const lineH = (size) => size * 1.3;
let maxBottom = 0;
for (const it of nodes) {
  const f = FONT[it.type] ?? FONT.text;
  const s = STYLE[it.type] ?? STYLE.text;
  const size = it.fontSize ?? f.size;
  const innerW = it.width - pad * 2;
  const lines = wrap(it.text ?? "", innerW, size, f.mono);
  const textH = lines.length * lineH(size);
  body.push(
    `<rect x="${it.x}" y="${it.y}" width="${it.width}" height="${it.height}" rx="8" fill="${s.bg}" stroke="${s.stroke}" stroke-width="1.5"/>`,
  );
  let ty = it.y + pad;
  if (it.verticalAlign !== "top" && it.height > textH + pad * 2) {
    ty = it.y + (it.height - textH) / 2;
  }
  for (const ln of lines) {
    ty += lineH(size) * 0.78;
    body.push(
      `<text x="${it.x + pad}" y="${ty}" font-size="${size}" font-weight="${f.weight}" ${f.mono ? 'font-family="monospace" ' : ""}fill="${s.color}">${esc(ln)}</text>`,
    );
  }
  maxBottom = Math.max(maxBottom, it.y + it.height);
}
for (const a of arrows) {
  const from = byId.get(a.from);
  const to = byId.get(a.to);
  if (!from || !to) continue;
  const p = center(from);
  const q = center(to);
  body.push(
    `<line x1="${p.cx}" y1="${p.cy}" x2="${q.cx}" y2="${q.cy}" stroke="#495057" stroke-width="1.5" marker-end="url(#arr)"/>`,
  );
  if (a.label) {
    const mx = (p.cx + q.cx) / 2;
    const my = (p.cy + q.cy) / 2;
    const lw = Math.max(...a.label.split("").map((c) => charW(c, 12))) * a.label.length + 8;
    body.push(
      `<rect x="${mx - lw / 2}" y="${my - 9}" width="${lw}" height="16" fill="#ffffff" opacity="0.85"/>`,
      `<text x="${mx}" y="${my + 3}" font-size="12" text-anchor="middle" fill="#495057">${esc(a.label)}</text>`,
    );
  }
}

const height = Math.max(667, Math.ceil(maxBottom) + 16);
const warnsXml = warnings.map((w) => `<!-- WARN: ${esc(w)} -->`).join("\n  ");
const svg = `<!-- plan=${planFile} board=${board.name ?? boardFile} width=${WIDTH} items=${items.length} nodes=${nodes.length} arrows=${arrows.length} elapsedMs=${elapsedMs} warns=${warnings.length} -->
  ${warnsXml}
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" font-family="system-ui, sans-serif">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#495057"/></marker></defs>
  ${body.join("\n  ")}
</svg>
`;

const out =
  outArg ??
  `phone-lab/shots/${basename(planFile, ".mjs")}-${(board.name ?? "board").replace(/[^a-z0-9-]+/gi, "-")}-${WIDTH}.svg`;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, svg);
console.log(
  `OK ${out} | items=${items.length} nodes=${nodes.length} arrows=${arrows.length} | ${elapsedMs}ms | warns=${warnings.length}`,
);
for (const w of warnings) console.log(`  WARN ${w}`);
