// The editor skyr installs: one factory per terminal session, built from Pi's own editor class.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createBar } from "../src/chrome/bar.js";
import { createEditorHost } from "../src/chrome/editor-host.js";
import { loaderIndicator } from "../src/ui/spinner.js";
import { parentSession, scratchDir } from "./session.js";
import { realIndicator, recordingUi } from "./ui.js";
import {
  keybindings,
  mountedEditor,
  testPaint,
  voiceCtx,
  withCreds,
} from "./voice.js";
import { fakeWorking } from "./working.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
});

type Ctx = ReturnType<typeof voiceCtx>;

const ownFrames = loaderIndicator(testPaint()).frames ?? [];

const newHost = () =>
  createEditorHost({
    working: fakeWorking(),
    bar: createBar(() => false),
    mode: "color",
    ownFrames: () => ownFrames,
    parked: () => false,
  });
type Entry = { type: string; message?: { role: string; content?: unknown } };

/** A message entry as a session file holds it. */
const said = (role: string, content: unknown): Entry => ({
  type: "message",
  message: { role, content },
});

/** The host's mount, handed the narrow context the tests build. */
const mount = (
  host: ReturnType<typeof newHost>,
  ctx: Ctx,
  reason: "startup" | "reload" | "new" | "resume" | "fork" = "startup",
  entries: Entry[] = [],
  isIdle: () => boolean = () => true,
) =>
  host.mount(
    {
      ui: ctx.ui,
      sessionManager: { buildContextEntries: () => entries },
      isIdle,
    } as never,
    reason,
  );

const workingIndicator = () =>
  realIndicator("working", "Working", {
    indicator: loaderIndicator(testPaint()),
  });

test("the host installs one editor that asks Pi to embed the working status", async () => {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx();
  await mount(host, ctx);
  expect(ctx.ui.setEditorComponent).toHaveBeenCalledTimes(1);
  expect(mountedEditor(ctx.ui).embedWorkingStatus).toBe(true);
});

test("the extension's class sits under the working line: its rows are drawn below the line", async () => {
  const host = newHost();
  host.extend(
    (Base) =>
      class extends Base {
        override render(width: number): string[] {
          return [...super.render(width), "extension row"];
        }
      },
  );
  const ctx = voiceCtx();
  await mount(host, ctx);
  const ed = mountedEditor(ctx.ui);
  ed.setWorkingStatusIndicator(workingIndicator());
  const rows = ed.render(60).map(stripTerminalSequences);
  expect(rows[0]).toMatch(/^[·✧✦] Working/);
  expect(rows[1]).toBe("─".repeat(60));
  expect(rows.at(-1)).toBe("extension row");
});

test("a foreign editor installed before keeps the slot and nothing is installed", async () => {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx({ installed: () => ({}) });
  await mount(host, ctx);
  expect(ctx.ui.setEditorComponent).not.toHaveBeenCalled();
  expect(host.owns(ctx.ui)).toBe(false);
});

test("a second mount while the host's own editor is installed replaces it, and only the newest factory is owned", async () => {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx();
  await mount(host, ctx);
  const first = ctx.ui.setEditorComponent.mock.calls[0]?.[0];
  await mount(host, ctx);
  const second = ctx.ui.setEditorComponent.mock.calls[1]?.[0];
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
  expect(host.owns(ctx.ui)).toBe(true);
  ctx.ui.getEditorComponent.mockReturnValue(first);
  expect(host.owns(ctx.ui)).toBe(false);
});

test("owns is false once another extension has installed its editor", async () => {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx();
  await mount(host, ctx);
  expect(host.owns(ctx.ui)).toBe(true);
  ctx.ui.setEditorComponent((() => ({})) as never);
  expect(host.owns(ctx.ui)).toBe(false);
});

test("a mount still waiting for Pi's module when the session ends installs nothing", async () => {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx();
  const pending = mount(host, ctx);
  host.stop();
  await pending;
  expect(ctx.ui.setEditorComponent).not.toHaveBeenCalled();
  expect(host.owns(ctx.ui)).toBe(false);
});

/** Presses ↑ in the mounted editor and reads what it brought back. */
async function historyAfter(
  reason: Parameters<typeof mount>[2],
  entries: Entry[],
  presses = 1,
) {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx();
  await mount(host, ctx, reason, entries);
  const ed = mountedEditor(ctx.ui);
  const seen: string[] = [];
  for (let i = 0; i < presses; i++) {
    ed.handleInput("\x1b[A");
    seen.push(ed.getText());
  }
  return seen;
}

test("after a reload, resume or fork, ↑ brings back the session's latest prompt first and the earlier ones in order", async () => {
  const entries = [
    said("user", "first"),
    said("assistant", [{ type: "text", text: "ok" }]),
    said("user", [
      { type: "text", text: "sec" },
      { type: "text", text: "ond" },
    ]),
    said("user", "third"),
  ];
  for (const reason of ["reload", "resume", "fork", "new"] as const)
    expect(await historyAfter(reason, entries, 3)).toEqual([
      "third",
      "second",
      "first",
    ]);
});

test("at startup the editor starts with no history, because Pi fills it after the bind", async () => {
  expect(await historyAfter("startup", [said("user", "earlier")])).toEqual([
    "",
  ]);
});

test("a rebuild of the factory carries the prompts sent since the last build, and a startup mount's first build starts bare", async () => {
  const host = newHost();
  host.extend((Base) => Base);
  const ctx = voiceCtx();
  const entries: Entry[] = [said("user", "before")];
  await mount(host, ctx, "startup", entries);
  const last = () => {
    const ed = mountedEditor(ctx.ui);
    ed.handleInput("\x1b[A");
    return ed.getText();
  };
  expect(last()).toBe("");
  entries.push(said("user", "after"));
  expect(last()).toBe("after");
});

test("only the user's text counts: assistant messages, tool results and image-only messages add nothing", async () => {
  const entries = [
    said("user", "kept"),
    said("assistant", "no"),
    said("toolResult", [{ type: "text", text: "no" }]),
    said("user", [{ type: "image", data: "", mimeType: "image/png" }]),
    { type: "custom", message: undefined },
  ];
  expect(await historyAfter("reload", entries, 2)).toEqual(["kept", "kept"]);
});

test("an old entry with null content does not throw", async () => {
  expect(
    await historyAfter("reload", [said("user", "kept"), said("user", null)]),
  ).toEqual(["kept"]);
});

test("without an extension the host still installs an editor, and it draws the working line above a plain rule", async () => {
  const host = newHost();
  const ctx = voiceCtx();
  await mount(host, ctx);
  expect(ctx.ui.setEditorComponent).toHaveBeenCalledTimes(1);
  const ed = mountedEditor(ctx.ui);
  ed.setWorkingStatusIndicator(workingIndicator());
  const rows = ed.render(60).map(stripTerminalSequences);
  expect(rows[0]).toMatch(/^[·✧✦] Working/);
  expect(rows[1]).toBe("─".repeat(60));
});

test("after another extension installs its editor, a session start that Pi has reset installs skyr's again", async () => {
  const host = newHost();
  const ctx = voiceCtx({ installed: () => ({}) });
  await mount(host, ctx);
  expect(ctx.ui.setEditorComponent).not.toHaveBeenCalled();
  // Pi resets the slot to its default editor at every session end
  ctx.ui.getEditorComponent.mockReturnValue(undefined);
  await mount(host, ctx);
  expect(ctx.ui.setEditorComponent).toHaveBeenCalledTimes(1);
  expect(host.owns(ctx.ui)).toBe(false);
});

test("the bar's keys sit under the extension: the extension's key hook sees every key before the bar does", async () => {
  const bar = {
    listing: vi.fn(() => true),
    move: vi.fn(() => true),
    enter: vi.fn(() => true),
    close: vi.fn(),
  };
  const host = createEditorHost({
    working: fakeWorking(),
    bar,
    mode: "color",
    ownFrames: () => ownFrames,
    parked: () => false,
  });
  const seen: string[] = [];
  host.extend(
    (Base) =>
      class extends Base {
        override handleInput(data: string) {
          seen.push(data);
          // The extension swallows ↑ and lets the rest through
          if (data !== "\x1b[A") super.handleInput(data);
        }
      },
  );
  const ctx = voiceCtx();
  await mount(host, ctx);
  const ed = mountedEditor(ctx.ui);
  ed.handleInput("\x1b[A");
  ed.handleInput("\x1b[B");
  expect(seen).toEqual(["\x1b[A", "\x1b[B"]);
  expect(bar.move.mock.calls).toEqual([[1]]);
});

test("the editor's idle check asks the ctx it was mounted with", async () => {
  const bar = {
    listing: vi.fn(() => true),
    move: vi.fn(),
    enter: vi.fn(),
    close: vi.fn(),
  };
  const host = createEditorHost({
    working: fakeWorking(),
    bar,
    mode: "color",
    ownFrames: () => ownFrames,
    parked: () => false,
  });
  const ctx = voiceCtx();
  let idle = false;
  await mount(host, ctx, "startup", [], () => idle);
  const ed = mountedEditor(ctx.ui);
  ed.handleInput("\x1b");
  expect(bar.close).not.toHaveBeenCalled();
  idle = true;
  ed.handleInput("\x1b");
  expect(bar.close).toHaveBeenCalledTimes(1);
});

test("a ctx gone stale reads as busy, so Esc goes to Pi's interrupt", async () => {
  const bar = {
    listing: vi.fn(() => true),
    move: vi.fn(() => true),
    enter: vi.fn(() => true),
    close: vi.fn(),
  };
  const host = createEditorHost({
    working: fakeWorking(),
    bar,
    mode: "color",
    ownFrames: () => ownFrames,
    parked: () => false,
  });
  const ctx = voiceCtx();
  await mount(host, ctx, "startup", [], () => {
    throw new Error("stale");
  });
  const ed = mountedEditor(ctx.ui);
  const onEscape = vi.fn();
  ed.onEscape = onEscape;
  ed.handleInput("\x1b");
  expect(onEscape).toHaveBeenCalledTimes(1);
  expect(bar.close).not.toHaveBeenCalled();
});

test("skyr's real session mounts the working line over voice over the bar's keys over Pi's editor, so voice sees Esc before the bar", async () => {
  withCreds();
  const { ui, calls } = recordingUi();
  await parentSession({
    respond: () => fauxAssistantMessage("ok"),
    mode: "tui",
    ui,
  });
  const factory = calls.find(({ method }) => method === "setEditorComponent")
    ?.args[0] as (...args: unknown[]) => object;
  const editor = factory(
    { requestRender: () => {}, terminal: { rows: 40 } },
    { borderColor: (s: string) => s, selectList: {} },
    keybindings(),
  );
  const chain: string[] = [];
  for (
    let proto = Object.getPrototypeOf(editor);
    proto && proto.constructor.name !== "Editor";
    proto = Object.getPrototypeOf(proto)
  )
    if (proto.constructor.name) chain.push(proto.constructor.name);
  expect(chain).toEqual([
    "WorkingLineEditor",
    "VoiceEditor",
    "BarKeysEditor",
    "CustomEditor",
  ]);
});

test("the top rule says a draft is parked, and says nothing once it is back", async () => {
  let parked = true;
  const host = createEditorHost({
    working: fakeWorking(),
    bar: createBar(() => false),
    mode: "color",
    ownFrames: () => ownFrames,
    parked: () => parked,
  });
  const ctx = voiceCtx();
  await mount(host, ctx);
  const editor = mountedEditor(ctx.ui);
  const rule = () => stripTerminalSequences(editor.render(40)[0]!);
  expect(rule()).toBe(`${"─".repeat(21)} draft parked ${"─".repeat(5)}`);
  parked = false;
  expect(rule()).toBe("─".repeat(40));
});

test("up reaches this session's prompts first, then earlier sessions'", async () => {
  const dir = scratchDir("history");
  writeFileSync(
    join(dir, "old.jsonl"),
    [
      { type: "session", cwd: "/work" },
      said("user", "older"),
      said("user", "mine"),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  const host = newHost();
  const ctx = voiceCtx();
  await host.mount(
    {
      ui: ctx.ui,
      sessionManager: {
        buildContextEntries: () => [said("user", "mine")],
        getCwd: () => "/work",
        getSessionDir: () => dir,
        getSessionFile: () => undefined,
      },
      isIdle: () => true,
    } as never,
    "resume",
  );
  const editor = mountedEditor(ctx.ui);
  const up = () => {
    editor.handleInput("\u001b[A");
    return editor.getText();
  };
  editor.render(40);
  expect([up(), up(), up()]).toEqual(["mine", "older", "older"]);
});
