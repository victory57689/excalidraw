// 生成 phone-lab/scratch/s3/reading-page.html —— S3 方案的「手机阅读页」证明。
// 与 plan-s3-reading-page.mjs 的 run() 共用同一排版：这里直接调 run()，
// 把三块白板的卡片结果内联进单文件 HTML（375px 宽，无外部依赖）。
// 用法: node phone-lab/scratch/s3/build-page.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runModule = await import("../../plan-s3-reading-page.mjs");

const BOARDS = ["article-flow", "code-walkthrough", "brainstorm"];
const WIDTH = 375;

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const sections = [];
for (const name of BOARDS) {
  const board = JSON.parse(
    readFileSync(`${here}/../../boards/${name}.json`, "utf8"),
  );
  const items = await runModule.run(board.items, { width: WIDTH });
  const cards = items
    .map((it) => {
      const cls =
        it.kind === "title"
          ? "title"
          : it.kind === "code"
            ? "code"
            : it.kind === "step"
              ? "step"
              : it.kind === "aside"
                ? "aside"
                : it.type === "box"
                  ? "hl"
                  : "card";
      return `<div class="card ${cls}">${esc(it.text)}</div>`;
    })
    .join("\n      ");
  sections.push(`    <section>
      <h2>${esc(board.title ?? name)}</h2>
      ${cards}
    </section>`);
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>S3 阅读页 · 375px 手机排版</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f1f3f5; font-family: system-ui, "PingFang SC", sans-serif; }
  main { max-width: ${WIDTH}px; margin: 0 auto; padding: 12px 8px 32px; }
  h1 { font-size: 18px; margin: 12px 4px; color: #212529; }
  section { margin-bottom: 28px; }
  section h2 { font-size: 13px; color: #868e96; margin: 18px 4px 8px; font-weight: 600; }
  .card { background: #fff; border: 1px solid #dee2e6; border-radius: 10px;
          padding: 10px 12px; margin: 6px 0; font-size: 15px; line-height: 1.55;
          color: #343a40; white-space: pre-wrap; word-break: break-word; }
  .card.title { font-size: 21px; font-weight: 700; color: #1e1e1e; border: none; background: transparent; padding-bottom: 2px; }
  .card.step { border-left: 4px solid #4dabf7; }
  .card.hl { background: #e7f5ff; border-color: #74c0fc; font-weight: 600; color: #1864ab; }
  .card.code { font-family: ui-monospace, Consolas, monospace; font-size: 13px;
               background: #f8f9fa; border-color: #adb5bd; }
  .card.aside { background: #fff3bf; border-color: #f08c00; font-size: 14px; color: #5f3dc4; }
</style>
</head>
<body>
  <main>
    <h1>S3 阅读页（375px）</h1>
${sections.join("\n")}
  </main>
</body>
</html>
`;

mkdirSync(here, { recursive: true });
writeFileSync(`${here}/reading-page.html`, html);
console.log(`OK ${here}/reading-page.html (${BOARDS.length} boards, ${WIDTH}px)`);
