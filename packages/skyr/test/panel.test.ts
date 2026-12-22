/** The box through `openPanel`: what it draws, how it scrolls and how it goes. */
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import {
  openPanel,
  type Panel,
  type PanelContent,
  type PanelHint,
} from "../src/ui/panel.js";
import { sanitize } from "../src/ui/text.js";
import { panelHost } from "./panel-host.js";
import { expectInert, HOSTILE } from "./session.js";
import { CORPUS, WIDTHS_SWEEP } from "./ui.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const ESC = "\x1b";

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `row ${i}`);

async function open(
  content: Partial<PanelContent> = {},
  o: { rows?: number; title?: string } = {},
) {
  const host = panelHost(o);
  const closed = vi.fn();
  let panel!: Panel;
  const settled = openPanel(
    host.ui,
    { title: o.title ?? "box", rule: "off" },
    (p) => {
      panel = p;
      return {
        body: () => [],
        hints: () => [],
        key: () => false,
        closed,
        invalidate: () => {},
        ...content,
      };
    },
  );
  const box = await host.opened;
  const body = (width?: number) => box.lines(width).slice(1, -1);
  return { ...box, body, panel, settled, closed };
}

test("the frame is the titled rule, the body and the keys", async () => {
  const d = await open({
    body: () => [" hello"],
    hints: () => [{ text: "f follow up", rank: 1 }],
  });
  const lines = d.lines(40);
  expect(lines).toEqual([
    `── box ${"─".repeat(33)}`,
    " hello",
    `── f follow up · escape close ${"─".repeat(10)}`,
  ]);
});

test("the body takes at most half the terminal's rows, and never fewer than 3", async () => {
  const tall = await open({ body: () => numbered(50) }, { rows: 20 });
  expect(tall.body()).toEqual(numbered(10));
  const short = await open({ body: () => numbered(50) }, { rows: 2 });
  expect(short.body()).toEqual(numbered(3));
});

test("a longer body scrolls by line and page, stops at both ends and says where it is", async () => {
  const d = await open({ body: () => numbered(25) }, { rows: 20 });
  expect(d.lines().at(-1)).toContain("up/down scroll 1-10/25");
  d.press(UP);
  expect(d.body()[0]).toBe("row 0");
  d.press(DOWN, DOWN);
  expect(d.body()[0]).toBe("row 2");
  d.press(PAGE_DOWN, PAGE_DOWN, PAGE_DOWN);
  expect(d.body()).toEqual(numbered(25).slice(15));
  expect(d.lines().at(-1)).toContain("scroll 16-25/25");
  d.press(UP);
  expect(d.body()[0]).toBe("row 14");
  d.press(PAGE_UP, PAGE_UP);
  expect(d.body()[0]).toBe("row 0");
});

test("a body that fits shows no scroll hint", async () => {
  const d = await open({ body: () => numbered(3) });
  expect(d.lines().at(-1)).not.toContain("scroll");
});

test("a wanted row is reached as the body grows, until the user scrolls", async () => {
  let rows = 12;
  const d = await open({ body: () => numbered(rows) }, { rows: 20 });
  d.panel.scrollTo(8);
  expect(d.body()[0]).toBe("row 2");
  rows = 16;
  expect(d.body()[0]).toBe("row 6");
  rows = 30;
  expect(d.body()[0]).toBe("row 8");
  d.press(UP);
  rows = 40;
  expect(d.body()[0]).toBe("row 7");
});

test("the content is asked for a key before the panel closes or scrolls on it", async () => {
  const d = await open(
    { body: () => numbered(50), key: (data) => data === ESC || data === DOWN },
    { rows: 20 },
  );
  d.lines();
  d.press(DOWN);
  expect(d.body()[0]).toBe("row 0");
  d.press(ESC);
  expect(d.closed).not.toHaveBeenCalled();
});

test("narrow panes drop hints by rank, the close key last", async () => {
  const hints: PanelHint[] = [
    { text: "first", rank: 2 },
    { text: "second", rank: 1 },
  ];
  const d = await open({ body: () => numbered(50), hints: () => hints });
  const at = (width: number) => d.lines(width).at(-1);
  expect(at(100)).toContain("scroll");
  expect(at(40)).toContain("first · second · escape close");
  expect(at(40)).not.toContain("scroll");
  expect(at(30)).toContain("first · escape close");
  expect(at(30)).not.toContain("second");
  expect(at(18)).toContain("── escape close ──");
});

test("every width draws within it, and a hostile title stays inert", async () => {
  const d = await open(
    { body: () => [HOSTILE, ...CORPUS].map(sanitize) },
    { title: HOSTILE },
  );
  for (const width of WIDTHS_SWEEP)
    for (const line of d.component.render(width))
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  expectInert([d.component.render(80)[0] ?? ""], 80);
});

test("the cancel key closes, settles the box and closes the content once", async () => {
  const d = await open();
  d.press(ESC);
  await d.settled;
  d.component.dispose();
  expect(d.closed).toHaveBeenCalledTimes(1);
});

test("dispose without done, as on a session switch, closes the content once and settles the box", async () => {
  const d = await open();
  d.component.dispose();
  d.component.dispose();
  await d.settled;
  expect(d.closed).toHaveBeenCalledTimes(1);
});

test.each(["body", "hints", "key"] as const)(
  "a throw in %s closes the box and rejects with it",
  async (where) => {
    const boom = new Error("boom");
    const d = await open({
      [where]: () => {
        throw boom;
      },
    });
    const rejected = expect(d.settled).rejects.toBe(boom);
    d.component.render(40);
    d.press("x");
    await rejected;
    expect(d.closed).toHaveBeenCalledTimes(1);
  },
);

test("the content closes its own box, once", async () => {
  const d = await open({ body: () => [" hello"] });
  d.panel.close();
  await d.settled;
  d.panel.close();
  expect(d.closed).toHaveBeenCalledTimes(1);
});
