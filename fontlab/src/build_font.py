#!/usr/bin/env python3
"""Seedling 字体生成器（验收项 7 · 字体 agent 工具）

骨架笔画 = 5x7 点阵骨架（原创设计），按笔宽逐格扩成轮廓矩形：
- 所有格子矩形内部不相交（最多共边），绕向天然一致，非零环绕规则下
  不会出现参考实现那种「交叠镂空」（作业 §12 的坑）。
- 网格 9 行 x unit：row0-1 下伸区，baseline=200，x 高区 row2-6，cap 区 row2-8。
- --version 0.1：小写直接复用大写骨架（smallcap 风格，初版）。
- --version 0.2：按发布 agent 评审修改——小写分 x 高/上伸/下伸三组，
  i/j 加 dot，g/j/p/q/y 加下伸尾巴，数字 0 加斜杠以区分 O。
- --log：把一条 progress.jsonl（status 依 --state）追加进 fontlab/progress.jsonl。

用法: python fontlab/src/build_font.py --version 0.1 --state ready --log
"""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

UNIT = 100
EM = 900
BASELINE = 200
CAP_BOTTOM = 2  # cap 字母骨架占 grid row 2..8
GLYPHS_CLAIM = "A-Z a-z 0-9 space"
FONT_NAME = "Seedling"

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
PROGRESS = ROOT / "progress.jsonl"

# 5x7 骨架（'#'=有笔画），行从上到下 7 行、每行 5 列；原创点阵设计
BITMAPS = {
    "A": ".###./#...#/#...#/#####/#...#/#...#/#...#",
    "B": "####./#...#/#...#/####./#...#/#...#/####.",
    "C": ".###./#...#/#..../#..../#..../#...#/.###.",
    "D": "###../#..#./#...#/#...#/#...#/#..#./###..",
    "E": "#####/#..../#..../####./#..../#..../#####",
    "F": "#####/#..../#..../####./#..../#..../#....",
    "G": ".###./#...#/#..../#.###/#...#/#...#/.####",
    "H": "#...#/#...#/#...#/#####/#...#/#...#/#...#",
    "I": "#####/..#../..#../..#../..#../..#../#####",
    "J": "..###/...#./...#./...#./...#./#..#./.##..",
    "K": "#...#/#..#./#.#../##.../#.#../#..#./#...#",
    "L": "#..../#..../#..../#..../#..../#..../#####",
    "M": "#...#/##.##/#.#.#/#.#.#/#...#/#...#/#...#",
    "N": "#...#/##..#/#.#.#/#..##/#...#/#...#/#...#",
    "O": ".###./#...#/#...#/#...#/#...#/#...#/.###.",
    "P": "####./#...#/#...#/####./#..../#..../#....",
    "Q": ".###./#...#/#...#/#...#/#.#.#/#..#./.##.#",
    "R": "####./#...#/#...#/####./#.#../#..#./#...#",
    "S": ".####/#..../#..../.###./....#/....#/####.",
    "T": "#####/..#../..#../..#../..#../..#../..#..",
    "U": "#...#/#...#/#...#/#...#/#...#/#...#/.###.",
    "V": "#...#/#...#/#...#/#...#/.#.#./.#.#./..#..",
    "W": "#...#/#...#/#...#/#.#.#/#.#.#/##.##/#...#",
    "X": "#...#/.#.#./..#../..#../..#../.#.#./#...#",
    "Y": "#...#/.#.#./..#../..#../..#../..#../..#..",
    "Z": "#####/....#/...#./..#../.#.../#..../#####",
    "0": ".###./#..##/#.#.#/##..#/#.#.#/##..#/.###.",
    "1": "..#../.##../..#../..#../..#../..#../.###.",
    "2": ".###./#...#/....#/...#./..#../.#.../#####",
    "3": "####./....#/....#/.###./....#/....#/####.",
    "4": "...#./..##./.#.#./#..#./#####/...#./...#.",
    "5": "#####/#..../####./....#/....#/#...#/.###.",
    "6": ".##../#..../#..../####./#...#/#...#/.###.",
    "7": "#####/....#/...#./..#../.#.../.#.../.#...",
    "8": ".###./#...#/#...#/.###./#...#/#...#/.###.",
    "9": ".###./#...#/#...#/.####/....#/....#/.###.",
    " ": "...../...../...../...../...../...../.....",
}
for _ch in list(BITMAPS):  # 统一成 7 行 5 列
    _rows = BITMAPS[_ch].split("/")
    assert len(_rows) == 7 and all(len(r) == 5 for r in _rows), (_ch, _rows)

X_HEIGHT = set("acemnorsuvwxz")   # 用骨架中段 5 行
ASCENDERS = set("bdfhklt")        # 骨架上移到 row4..8
DESCENDERS = set("gpqyj")         # 骨架在 x 高区 + 下伸尾巴
DOTTED = set("ij")


def rows_of(ch: str):
    return BITMAPS[ch.upper()].split("/")


def cells_from_rows(rows, keep=None):
    """rows: 7 行骨架；keep=(r0,r1) 保留的行区间（含），返回格子坐标 (col,row0..6 索引)。"""
    out = []
    for r, row in enumerate(rows):
        if keep and not (keep[0] <= r <= keep[1]):
            continue
        for c, bit in enumerate(row):
            if bit == "#":
                out.append((c, r))
    return out


def rects_for(ch: str, version: str):
    """返回 [(x0,y0,x1,y1), ...]，y 以字体坐标（baseline=200，row0 底部）。"""
    def to_rect(c, r, bottom_row):
        grid_row = bottom_row + (6 - r)  # 骨架行 r=0(顶) → grid 高处
        x0, y1 = c * UNIT, (grid_row + 1) * UNIT
        return (x0, y1 - UNIT, x0 + UNIT, y1)

    rects = []
    rows = rows_of(ch)
    if ch.isupper() or ch.isdigit() or ch == " ":
        for c, r in cells_from_rows(rows):
            rects.append(to_rect(c, r, CAP_BOTTOM))
        if ch == "0" and version != "0.1":
            # 0.2 起加中心点：点式零，与大写 O 明确区分（格子矩形，无斜多边形）
            rects.append(to_rect(2, 3, CAP_BOTTOM))
        return rects

    # —— 小写 ——
    if version == "0.1":
        for c, r in cells_from_rows(rows):
            rects.append(to_rect(c, r, CAP_BOTTOM))
        return rects

    if ch in ASCENDERS:
        keep = (0, 4)  # 骨架顶 5 行 → row4..8
        base = 4
    else:            # X_HEIGHT 与 DESCENDERS 共用 x 高区 row2..6
        keep = (1, 5)
        base = 2
    for c, r in cells_from_rows(rows, keep=keep):
        rects.append(to_rect(c, r, base))

    if ch in DOTTED:
        rects.append((2 * UNIT, 9 * UNIT - UNIT, 3 * UNIT, 9 * UNIT))  # dot @ row8
    if ch in DESCENDERS:
        rects.append((2 * UNIT, 1 * UNIT, 3 * UNIT, 2 * UNIT))  # 尾 @ row1
        if ch == "g":
            rects.append((1 * UNIT, 1 * UNIT, 2 * UNIT, 2 * UNIT))
            rects.append((3 * UNIT, 1 * UNIT, 4 * UNIT, 2 * UNIT))
            rects.append((2 * UNIT, 0 * UNIT, 3 * UNIT, 1 * UNIT))
        if ch == "p":
            rects.append((1 * UNIT, 1 * UNIT, 2 * UNIT, 2 * UNIT))
        if ch == "q":
            rects.append((3 * UNIT, 1 * UNIT, 4 * UNIT, 2 * UNIT))
    return rects


def build(version: str):
    chars = [chr(c) for c in range(ord("A"), ord("Z") + 1)]
    chars += [chr(c) for c in range(ord("a"), ord("z") + 1)]
    chars += [chr(c) for c in range(ord("0"), ord("9") + 1)]
    chars.append(" ")

    fb = FontBuilder(EM, isTTF=True)
    glyph_order = [".notdef"] + chars
    fb.setupGlyphOrder(glyph_order)
    fb.setupCharacterMap({ord(c): c for c in chars})

    advance = 5 * UNIT + 2 * UNIT
    glyf, metrics = {}, {".notdef": (advance, 0)}
    for ch in chars:
        pen = TTGlyphPen(None)
        for x0, y0, x1, y1 in rects_for(ch, version):
            pen.moveTo((x0, y0))
            pen.lineTo((x1, y0))
            pen.lineTo((x1, y1))
            pen.lineTo((x0, y1))
            pen.closePath()
        glyf[ch] = pen.glyph()
        metrics[ch] = (advance, 0)
    glyf[".notdef"] = TTGlyphPen(None).glyph()

    fb.setupGlyf(glyf)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=860, descent=-140)
    fb.setupOS2(sTypoAscender=860, sTypoDescender=-140, usWinAscent=900, usWinDescent=200)
    fb.setupPost(isFixedPitch=0)
    fb.setupNameTable({
        "familyName": FONT_NAME,
        "styleName": "Regular",
        "uniqueFontIdentifier": f"{FONT_NAME}-{version}",
        "fullName": f"{FONT_NAME} {version}",
        "psName": f"{FONT_NAME}-{version.replace('.', '-')}",
        "version": f"Version {version}",
    })
    fb.setupMaxp()

    DIST.mkdir(parents=True, exist_ok=True)
    ttf = DIST / f"{FONT_NAME}-{version}.ttf"
    woff2 = DIST / f"{FONT_NAME}-{version}.woff2"
    fb.save(ttf)
    f = TTFont(ttf)
    f.flavor = "woff2"
    f.save(woff2)

    # 回读校验：魔数 + cmap 覆盖 + 轮廓非空
    back = TTFont(woff2)
    cmap = back.getBestCmap()
    missing = [c for c in chars if c != " " and ord(c) not in cmap]
    head = open(woff2, "rb").read(4)
    assert head == b"wOF2", head
    assert not missing, missing
    assert back["glyf"]["A"].numberOfContours > 0
    return {
        "font": FONT_NAME,
        "version": version,
        "file": f"dist/{FONT_NAME}-{version}.woff2",
        "glyphs": GLYPHS_CLAIM,
        "cmapOk": True,
        "woff2Bytes": woff2.stat().st_size,
        "ttfBytes": ttf.stat().st_size,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True, choices=["0.1", "0.2"])
    ap.add_argument("--state", default="ready", choices=["designing", "ready", "ack"])
    ap.add_argument("--note", default="")
    ap.add_argument("--log", action="store_true", help="追加 progress.jsonl")
    args = ap.parse_args()

    info = build(args.version)
    print(json.dumps(info, ensure_ascii=False))

    if args.log:
        entry = {
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "agent": "font-agent",
            "font": FONT_NAME,
            "version": args.version,
            "status": args.state,
            "file": info["file"],
            "glyphs": GLYPHS_CLAIM,
            **({"note": args.note} if args.note else {}),
        }
        with open(PROGRESS, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
        print("progress.jsonl +1:", entry["status"], entry["version"])


if __name__ == "__main__":
    main()
