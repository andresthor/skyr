import { afterEach, expect, test, vi } from "vitest";
import { registerStash } from "../src/chrome/stash.js";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** skyr's stash on a host that records the input's text. */
function stash() {
  let text = "";
  let press: (ctx: unknown) => Promise<void> = async () => {};
  const handlers: Handler[] = [];
  const ui = {
    getEditorText: () => text,
    setEditorText: (next: string) => {
      text = next;
    },
  };
  const ctx = { ui, hasUI: true, mode: "tui" };
  let covered = false;
  const { parked } = registerStash(
    {
      registerShortcut: (_key: string, o: { handler: typeof press }) => {
        press = o.handler;
      },
      on: (_name: string, handler: Handler) => handlers.push(handler),
    } as never,
    () => covered,
  );
  return {
    parked,
    cover: (next: boolean) => {
      covered = next;
    },
    type: (next: string) => {
      text = next;
    },
    text: () => text,
    press: () => press(ctx),
    /** Pi clears the input, then says what was sent and by whom. */
    async send(source = "interactive") {
      text = "";
      for (const handler of handlers) handler({ source }, ctx);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

// The draft outlives a registration, so one test's must not reach the next
afterEach(async () => {
  const s = stash();
  if (s.parked()) await s.press();
});

test("a parked draft comes back after the next send, once", async () => {
  const s = stash();
  s.type("delete the build folder");
  await s.press();
  expect(s.text()).toBe("");
  expect(s.parked()).toBe(true);
  await s.send();
  expect(s.text()).toBe("delete the build folder");
  expect(s.parked()).toBe(false);
  await s.send();
  expect(s.text()).toBe("");
});

test("a message no one typed leaves the draft parked, and a reload keeps it", async () => {
  const s = stash();
  s.type("draft");
  await s.press();
  await s.send("extension");
  expect(s.text()).toBe("");
  expect(stash().parked()).toBe(true);
});

test("the key on new text swaps it with the parked draft, and on an empty input takes it back", async () => {
  const s = stash();
  s.type("first");
  await s.press();
  s.type("second");
  await s.press();
  expect(s.text()).toBe("first");
  s.type("");
  await s.press();
  expect(s.text()).toBe("second");
  expect(s.parked()).toBe(false);
});

test("text in the input when a send settles is never overwritten", async () => {
  const s = stash();
  s.type("draft");
  await s.press();
  const sending = s.send();
  s.type("typed meanwhile");
  await sending;
  expect(s.text()).toBe("typed meanwhile");
  expect(s.parked()).toBe(true);
});

test("a send while a box stands over the input leaves the draft parked", async () => {
  const s = stash();
  s.type("draft");
  await s.press();
  s.cover(true);
  await s.send();
  expect(s.parked()).toBe(true);
  s.cover(false);
  await s.send();
  expect(s.text()).toBe("draft");
});

test("the key is left alone where Pi binds it", () => {
  vi.stubEnv("WSL_DISTRO_NAME", "distro");
  const registerShortcut = vi.fn();
  registerStash({ registerShortcut, on: () => {} } as never, () => false);
  expect(registerShortcut).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});
