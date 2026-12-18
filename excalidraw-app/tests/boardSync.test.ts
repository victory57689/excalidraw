import type { ExcalidrawElement } from "@excalidraw/element/types";

import {
  boardItemsToElements,
  mergeBoardElements,
} from "../components/BoardChatPanel";

import type { BoardItem } from "../components/BoardChatPanel";

const sampleItems = (): BoardItem[] => [
  {
    id: "title",
    type: "heading",
    text: "Agent 三部分",
    x: 80,
    y: 80,
    width: 220,
    height: 43,
    fontSize: 28,
  },
  {
    id: "box1",
    type: "box",
    text: "感知",
    x: 80,
    y: 160,
    width: 180,
    height: 64,
  },
  {
    id: "box2",
    type: "box",
    text: "决策",
    x: 356,
    y: 160,
    width: 180,
    height: 64,
  },
  {
    id: "note1",
    type: "note",
    text: "记忆",
    x: 632,
    y: 160,
    width: 180,
    height: 80,
  },
  {
    id: "arrow1",
    type: "arrow",
    from: "box1",
    to: "box2",
    x: 260,
    y: 192,
    width: 96,
    height: 1,
    points: [
      [0, 0],
      [96, 0],
    ],
  },
];

const handDrawn = {
  id: "user_rectangle",
  type: "rectangle",
  x: 10,
  y: 10,
  width: 50,
  height: 50,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  isDeleted: false,
  version: 3,
} as unknown as ExcalidrawElement;

describe("board sync element mapping & merge", () => {
  it("maps items to mcp_ elements with stable label ids and bound arrows", () => {
    const elements = boardItemsToElements(sampleItems());
    const byId = new Map(elements.map((el) => [el.id, el]));

    expect(byId.get("mcp_title")?.type).toBe("text");
    expect(byId.get("mcp_box1")?.type).toBe("rectangle");
    expect(byId.get("mcp_box1__label")).toMatchObject({
      type: "text",
      text: "感知",
      containerId: "mcp_box1",
    });
    expect(byId.get("mcp_arrow1")).toMatchObject({
      type: "arrow",
      startBinding: { elementId: "mcp_box1" },
      endBinding: { elementId: "mcp_box2" },
    });
  });

  it("preserves hand-drawn elements and reuses unchanged mcp_ elements", () => {
    const first = boardItemsToElements(sampleItems());
    const mergedFirst = mergeBoardElements([handDrawn], first);

    expect(mergedFirst[0]).toBe(handDrawn);
    expect(mergedFirst).toHaveLength(1 + first.length);

    const moved = sampleItems().map((item) =>
      item.id === "box2" ? { ...item, x: 400 } : item,
    );
    const second = boardItemsToElements(moved);
    const mergedSecond = mergeBoardElements(mergedFirst, second);
    const prevById = new Map(mergedFirst.map((el) => [el.id, el]));
    const nextById = new Map(mergedSecond.map((el) => [el.id, el]));

    expect(nextById.get("user_rectangle")).toBe(handDrawn);
    expect(nextById.get("mcp_title")).toBe(prevById.get("mcp_title"));
    expect(nextById.get("mcp_title__label")).toBe(
      prevById.get("mcp_title__label"),
    );
    expect(nextById.get("mcp_box1")).toBe(prevById.get("mcp_box1"));
    expect(nextById.get("mcp_box2")).not.toBe(prevById.get("mcp_box2"));
    expect(nextById.get("mcp_box2")?.x).toBe(400);
    expect(nextById.get("mcp_box2")?.version).toBe(
      (prevById.get("mcp_box2")?.version ?? 0) + 1,
    );
  });

  it("removes only mcp_ elements when the board is cleared", () => {
    const merged = mergeBoardElements(
      [handDrawn],
      boardItemsToElements(sampleItems()),
    );
    const cleared = mergeBoardElements(merged, []);

    expect(cleared).toEqual([handDrawn]);
  });
});
