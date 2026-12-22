import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import {
  call,
  type Parent,
  parentSession,
  results,
  router,
  script,
  taskOf,
  textOf,
} from "./session.js";

const STOCK = [
  "export function take(stock, name, n) {",
  "  const item = stock.find((i) => i.name === name);",
  "  if (!item) throw new Error(`no ${name}`);",
  "  if (n > item.amount) throw new Error(`only ${item.amount} left`);",
  "  item.amount -= n;",
  "}",
  "",
].join("\n");

const edit = (
  id: string,
  oldText: string,
  newText: string,
  path = "stock.js",
) => fauxToolCall("edit", { path, edits: [{ oldText, newText }] }, { id });

/** What the model got back for each of `calls`, made on a file holding `STOCK`. */
async function errors(...calls: ReturnType<typeof fauxToolCall>[]) {
  const parent: Parent = await parentSession({
    respond: script(fauxAssistantMessage(calls)),
  });
  writeFileSync(join(parent.cwd, "stock.js"), STOCK);
  await parent.session.prompt("go");
  const byId = results(parent.session);
  return calls.map(({ id }) => textOf(byId.get(id)!));
}

test("a missed edit keeps Pi's error and shows the lines it was closest to, numbered", async () => {
  const [text] = await errors(
    edit(
      "a",
      "  if (!item) throw new Error('missing');\n  if (n > item.amount) throw new Error(`only ${item.amount} left`);\n  item.amount -= n;",
      "x",
    ),
  );
  expect(text).toContain("Could not find the exact text in stock.js");
  expect(text).toContain("Closest lines, 2 of 3 match:\n3│  if (!item)");
  expect(text).toContain("\n5│  item.amount -= n;");
});

test("an edit that is already in the file says where, and one unlike anything says nothing", async () => {
  const [done, unlike] = await errors(
    edit("a", "  item.amount = item.amount - n;", "  item.amount -= n;\n}"),
    edit("b", "SELECT * FROM users WHERE id = 1;", "y"),
  );
  expect(done).toContain(
    "already applied: its newText is in the file at line 5",
  );
  expect(unlike).toMatch(/newlines\.$/);
});

test("a wrong file name gets the names beside it, on a read too", async () => {
  const [read, edited] = await errors(
    fauxToolCall("read", { path: "stock.ts" }, { id: "a" }),
    edit("b", "one", "two", "stok.js"),
  );
  expect(read).toContain("Similar names in that folder: stock.js");
  expect(edited).toContain("Similar names in that folder: stock.js");
});

test("a subagent gets the same hint", async () => {
  let seen = "";
  const parent = await parentSession({
    respond: router([call({ prompt: "fix", tools: ["edit"] })], (context) => {
      const last = context.messages.at(-1)!;
      if (last.role !== "toolResult")
        return fauxAssistantMessage([edit("e", "  item.amount -= m;", "x")]);
      seen = textOf(last);
      return fauxAssistantMessage("done");
    }),
  });
  writeFileSync(join(parent.cwd, "stock.js"), STOCK);
  await parent.session.prompt("go");
  expect(parent.requests.some((r) => taskOf(r) === "fix")).toBe(true);
  expect(seen).toContain("Closest line:\n5│  item.amount -= n;");
}, 30_000);

test("a folder beside the path gets no hint when nothing in it is near", async () => {
  const parent = await parentSession({
    respond: script(
      fauxAssistantMessage([
        fauxToolCall("read", { path: "sub/zzz.md" }, { id: "a" }),
      ]),
    ),
  });
  mkdirSync(join(parent.cwd, "sub"));
  writeFileSync(join(parent.cwd, "sub", "index.ts"), "");
  await parent.session.prompt("go");
  expect(textOf(results(parent.session).get("a")!)).not.toContain("Similar");
});

test("a newText that is another line's right text does not hide the line still to change", async () => {
  const parent = await parentSession({
    respond: script(
      fauxAssistantMessage([
        edit(
          "a",
          "  return computeTotal(list);",
          "  return computeTotal(items);",
          "two.js",
        ),
      ]),
    ),
  });
  writeFileSync(
    join(parent.cwd, "two.js"),
    "  return computeTotal(items);\n}\n  return computeTotals(list);\n",
  );
  await parent.session.prompt("go");
  const text = textOf(results(parent.session).get("a")!);
  expect(text).toContain("Closest line:\n3│  return computeTotals(list);");
  expect(text).not.toContain("already applied");
});

test("many missed edits are hinted three times and counted after that", async () => {
  const edits = [1, 2, 3, 4, 5].map((n) => ({
    oldText: `  item.amount -= m${n};`,
    newText: "x",
  }));
  const [text] = await errors(
    fauxToolCall("edit", { path: "stock.js", edits }, { id: "a" }),
  );
  expect(text!.match(/Closest line:/g)).toHaveLength(3);
  expect(text).toContain("2 more of the edits are not in the file either.");
});

test("lines that differ only by a final newline are not called indented differently", async () => {
  const parent = await parentSession({
    respond: script(
      fauxAssistantMessage([edit("a", "foo();\nbar();\n", "x", "end.js")]),
    ),
  });
  writeFileSync(join(parent.cwd, "end.js"), "a\nfoo();\nbar();");
  await parent.session.prompt("go");
  expect(textOf(results(parent.session).get("a")!)).toContain(
    "Closest lines:\n2│foo();",
  );
});

test("a newText cut inside a word, or beside an oldText too long to place, is not called applied", async () => {
  const long = Array.from({ length: 45 }, (_, i) => `const v${i} = ${i};`);
  const [cut, big] = await errors(
    edit("a", "  item.amount -= 1000;", "  if (n > item.amou"),
    edit("b", long.join("\n"), "  item.amount -= n;\n}"),
  );
  expect(cut).not.toContain("already applied");
  expect(big).not.toContain("already applied");
});
