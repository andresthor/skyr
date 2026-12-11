import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { registerTranscript } from "../src/transcript.js";
import { drawBlockHead } from "../src/ui/block.js";
import type { RecordSpec } from "../src/ui/record.js";
import { piTheme } from "./ui.js";

/** The transformer skyr registers for answers, and the surfaces it asked for. */
async function transformer() {
  let registered: { fn: MarkdownTransformer; types: unknown } | undefined;
  await registerTranscript({
    on() {},
    registerMarkdownTransformer: (
      fn: MarkdownTransformer,
      options: { messageTypes: unknown },
    ) => {
      registered = { fn, types: options.messageTypes };
    },
  } as never).ready;
  if (!registered) throw new Error("no transformer registered");
  const { fn, types } = registered;
  const context = {
    messageType: "assistant",
    isStreaming: false,
    availableWidth: 80,
  } as const;
  return { types, anchored: (markdown: string) => fn(markdown, context) };
}

describe("the anchor on an answer", () => {
  test("runs on answers only, not on your messages or thinking", async () => {
    expect((await transformer()).types).toEqual(["assistant"]);
  });

  test("leads a paragraph, sits inside a heading and replaces a bullet list's first marker", async () => {
    const { anchored } = await transformer();
    expect(anchored("Fixed both bugs.")).toBe("● Fixed both bugs.");
    expect(anchored("\n  Fixed.")).toBe("● Fixed.");
    expect(anchored("## Design note")).toBe("## ● Design note");
    expect(anchored("- first\n- second")).toBe("● first\n- second");
  });

  test("leaves Markdown it would change the meaning of: a numbered list, code, a table, a quote, an indented block, nothing", async () => {
    const { anchored } = await transformer();
    for (const markdown of [
      "1. first\n2. second",
      "```js\nx\n```",
      "| a | b |",
      "> quoted",
      "    indented code",
      "\tindented code",
      "  ```js\nx\n  ```",
      " 1. first\n 2. second",
      "---\ntext",
      "***",
      "* * *",
      "[ref]: https://example.com",
      "   ",
    ])
      expect(anchored(markdown)).toBe(markdown);
  });
});

describe("ui.blocks false", () => {
  test("registers no transformer and leaves Pi's thinking label alone", async () => {
    const settings = join(
      process.env.PI_CODING_AGENT_DIR as string,
      "skyr.json",
    );
    writeFileSync(settings, JSON.stringify({ ui: { blocks: false } }));
    onTestFinished(() => writeFileSync(settings, "{}"));
    const subscribed: string[] = [];
    let transformers = 0;
    await registerTranscript({
      on: (event: string) => subscribed.push(event),
      registerMarkdownTransformer: () => {
        transformers++;
      },
    } as never).ready;
    expect(transformers).toBe(0);
    expect(subscribed).toEqual([]);
  });
});

describe("the anchor under TERM=dumb", () => {
  test("is escaped, so the answer stays a paragraph and does not become a list", async () => {
    vi.stubEnv("TERM", "dumb");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { anchored } = await transformer();
    expect(anchored("Fixed both bugs.")).toBe("\\* Fixed both bugs.");
    expect(anchored("- first\n- second")).toBe("\\* first\n- second");
  });
});

const head = (verb: string, extra: Partial<RecordSpec> = {}): RecordSpec => ({
  mark: "done",
  verb,
  subject: ["x"],
  subjectKind: "text",
  facts: [],
  ...extra,
});

const draw = (heads: (RecordSpec | undefined)[], width = 80) =>
  drawBlockHead({ theme: piTheme(), mode: "ascii" }, heads, width, 1);

describe("a block's head line", () => {
  test("counts each kind in the order it first appears, the first word capitalised", () => {
    expect(draw([head("bash"), head("read"), head("bash"), head("edit")])).toBe(
      " * Ran 2 commands, read 1 file, edited 1 file",
    );
  });

  test("counts an agent call by its lanes, a background start apart from commands, and a question without a count", () => {
    expect(draw([head("agent", { count: 2 })])).toBe(" * Ran 2 agents");
    expect(draw([head("agent", { subject: ["reviewer"] })])).toBe(
      " * Ran 1 agent",
    );
    expect(draw([head("bash", { background: true }), head("bash")])).toBe(
      " * Started 1 background command, ran 1 command",
    );
    expect(draw([head("ask")])).toBe(" * Asked you");
    expect(draw([head("agent", { background: true, count: 2 })])).toBe(
      " * Started 2 background agents",
    );
  });

  test("names a verb it does not know, and a row drawn by the host as a tool", () => {
    expect(draw([head("deploy"), head("deploy")])).toBe(
      " * Used deploy 2 times",
    );
    expect(draw([undefined])).toBe(" * Used 1 tool");
  });

  test("trails an ellipsis while a call runs, and counts the calls that failed", () => {
    expect(draw([head("bash", { mark: "running" })])).toBe(
      " * Ran 1 command...",
    );
    expect(draw([head("bash"), head("bash", { mark: "failed" })])).toBe(
      " * Ran 2 commands - 1 failed",
    );
  });

  test("a call that moved work to the background is done: the block does not look busy", () => {
    expect(draw([head("bash", { background: true, mark: "running" })])).toBe(
      " * Started 1 background command",
    );
  });

  test("is cut to the width, inside the pad", () => {
    const line = draw([head("bash"), head("read"), head("edit")], 20);
    expect(line.length).toBeLessThanOrEqual(19);
    expect(line.endsWith("...")).toBe(true);
  });
});
