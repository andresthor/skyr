import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, test } from "vitest";
import {
  type Frame,
  type PeerRecord,
  postMessage,
  writeRecord,
} from "../src/peers/store.js";
import { identify } from "../src/shells/job.js";
import { type Parent, parentSession, textOf, toolsSeen } from "./session.js";

const rootOf = (parent: Parent) => join(parent.agentDir, "skyr", "peers");
const ownId = (parent: Parent) => parent.session.sessionManager.getSessionId();

/** The record of a peer run by this test's parent process, which is alive and not this Pi. */
async function livePeer(
  parent: Parent,
  fields: Partial<PeerRecord> = {},
): Promise<PeerRecord> {
  const token = (await identify(process.ppid))?.token;
  if (!token) throw new Error("ps cannot identify the test's parent process");
  const record: PeerRecord = {
    v: 1,
    sessionId: `peer-${randomUUID().slice(0, 8)}`,
    name: "planner",
    cwd: "/work/planner",
    pid: process.ppid,
    token,
    status: "idle",
    inbound: "hold",
    updatedAt: Date.now(),
    ...fields,
  };
  await writeRecord(rootOf(parent), record);
  return record;
}

/** Queues a message for the parent's session, as a peer's `send_peer` would. */
async function post(parent: Parent, text: string, fields: Partial<Frame> = {}) {
  const frame: Frame = {
    v: 1,
    id: randomUUID(),
    from: { sessionId: "peer-sender", name: "planner", cwd: "/work/planner" },
    to: ownId(parent),
    hops: 1,
    sentAt: Date.now(),
    text,
    ...fields,
  };
  await postMessage(rootOf(parent), frame);
  return frame;
}

/** An extension that resolves `next()` at each `agent_settled`. */
function settles(): { factory: ExtensionFactory; next(): Promise<void> } {
  let waiters: (() => void)[] = [];
  return {
    factory: (pi) => {
      pi.on("agent_settled", () => {
        const now = waiters;
        waiters = [];
        for (const w of now) w();
      });
    },
    next: () => new Promise<void>((r) => waiters.push(r)),
  };
}

const count = (requests: Parent["requests"], text: string) =>
  requests.flatMap((r) => r.messages).filter((m) => textOf(m).includes(text))
    .length;

/** Messages in the last request that carry `text`. */
const inLast = (requests: Parent["requests"], text: string) =>
  (requests.at(-1)?.messages ?? []).filter((m) => textOf(m).includes(text))
    .length;

const done = () => fauxAssistantMessage("done");

test("outside a terminal neither peer tool reaches the model and no record is written", async () => {
  const parent = await parentSession({ respond: done });
  await parent.session.prompt("go");
  expect(toolsSeen(parent.requests[0]!)).not.toContain("send_peer");
  expect(toolsSeen(parent.requests[0]!)).not.toContain("list_peers");
  expect(existsSync(join(rootOf(parent), "sessions"))).toBe(false);
});

test("a terminal session publishes its record, lists live peers and forgets dead ones", async () => {
  let listed = "";
  const parent = await parentSession({
    mode: "tui",
    respond: (context) => {
      const last = context.messages.at(-1);
      if (last?.role === "toolResult") {
        listed = textOf(last);
        return done();
      }
      return fauxAssistantMessage([
        fauxToolCall("list_peers", {}, { id: "l" }),
      ]);
    },
  });
  const own = JSON.parse(
    readFileSync(
      join(rootOf(parent), "sessions", `${ownId(parent)}.json`),
      "utf8",
    ),
  );
  expect(own).toMatchObject({ inbound: "hold", status: "idle" });
  const peer = await livePeer(parent);
  await livePeer(parent, { pid: 999_999, name: "gone" });
  await parent.session.prompt("go");
  expect(listed).toContain('"planner"');
  expect(listed).toContain(peer.sessionId.slice(-8));
  expect(listed).not.toContain("gone");
  expect(listed).toMatch(/this session holds peer messages/);
  expect(readdirSync(join(rootOf(parent), "sessions")).sort()).toEqual(
    [`${ownId(parent)}.json`, `${peer.sessionId}.json`].sort(),
  );
});

test("send_peer queues one message with its hop count and says what the receiver's policy does", async () => {
  const results: string[] = [];
  const parent = await parentSession({
    mode: "tui",
    respond: (context) => {
      const last = context.messages.at(-1);
      if (last?.role === "toolResult") {
        results.push(textOf(last));
        return done();
      }
      const to = textOf(last!).replace("send to ", "");
      return fauxAssistantMessage([
        fauxToolCall(
          "send_peer",
          { to, message: "please review" },
          { id: randomUUID() },
        ),
      ]);
    },
  });
  const peer = await livePeer(parent);
  const refusing = await livePeer(parent, {
    name: "closed",
    inbound: "refuse",
  });
  await parent.session.prompt("send to planner");
  await parent.session.prompt("send to closed");
  await parent.session.prompt("send to nobody");

  const inbox = join(rootOf(parent), "inbox", peer.sessionId);
  const [file] = readdirSync(inbox);
  const frame = JSON.parse(readFileSync(join(inbox, file!), "utf8"));
  expect(frame).toMatchObject({
    hops: 1,
    text: "please review",
    to: peer.sessionId,
  });
  expect(frame.from.sessionId).toBe(ownId(parent));
  expect(results[0]).toMatch(
    /Queued in "planner"'s inbox.*holds peer messages until its user approves/,
  );
  expect(results[1]).toMatch(/"closed" refuses peer messages/);
  expect(existsSync(join(rootOf(parent), "inbox", refusing.sessionId))).toBe(
    false,
  );
  expect(results[2]).toMatch(/no live peer is called "nobody".*"planner"/s);
});

test("a whole /peers verb offers no completion, so Enter runs the command instead of completing it", async () => {
  const parent = await parentSession({ mode: "tui", respond: done });
  const complete = (prefix: string) =>
    parent.session.extensionRunner
      .getCommand("peers")
      ?.getArgumentCompletions?.(prefix);
  expect(await complete("ac")).toEqual([{ value: "accept", label: "accept" }]);
  expect(await complete("accept")).toBeNull();
  expect(await complete("hold ")).toBeNull();
});

/** A parent whose model sends each prompt "send <text> to <peer>" as a `send_peer`, and records results. */
async function sender() {
  const results: string[] = [];
  let listed = "";
  const parent = await parentSession({
    mode: "tui",
    respond: (context) => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") {
        if (textOf(last).startsWith("You are")) listed = textOf(last);
        else results.push(textOf(last));
        return done();
      }
      if (textOf(last) === "list")
        return fauxAssistantMessage([
          fauxToolCall("list_peers", {}, { id: randomUUID() }),
        ]);
      const [, message = "", to = ""] =
        /^send (.*) to (.*)$/.exec(textOf(last)) ?? [];
      return fauxAssistantMessage([
        fauxToolCall("send_peer", { to, message }, { id: randomUUID() }),
      ]);
    },
  });
  return { parent, results, listed: () => listed };
}

test("peers started together show different ids, and the id shown reaches that peer", async () => {
  const { parent, results, listed } = await sender();
  const start = "01a264e2-1f00-7000-8000";
  const first = await livePeer(parent, { sessionId: `${start}-aaaaaaaa1111` });
  const second = await livePeer(parent, {
    sessionId: `${start}-bbbbbbbb2222`,
  });
  await parent.session.prompt("list");
  expect(listed()).toContain("(session aaaa1111)");
  expect(listed()).toContain("(session bbbb2222)");

  await parent.session.prompt("send hello to bbbb2222");
  expect(results.at(-1)).toMatch(/^Queued/);
  const inbox = (id: string) => join(rootOf(parent), "inbox", id);
  expect(readdirSync(inbox(second.sessionId))).toHaveLength(1);
  expect(existsSync(inbox(first.sessionId))).toBe(false);

  await parent.session.prompt("send hello to 01a264e2");
  expect(results.at(-1)).toMatch(
    /names 2 peers; pass one of their full session ids: .*aaaaaaaa1111.*bbbbbbbb2222/,
  );

  await parent.session.prompt(`send by full id to ${first.sessionId}`);
  await parent.session.prompt("send by part to aaaa111");
  expect(results.slice(-2).every((r) => r.startsWith("Queued"))).toBe(true);
  expect(readdirSync(inbox(first.sessionId))).toHaveLength(2);

  await parent.session.prompt("send short to aaa");
  expect(results.at(-1)).toMatch(/no live peer is called "aaa"/);
});

test("the same text to the same peer within 10 minutes is refused by the sender, before anything is written", async () => {
  const { parent, results } = await sender();
  const peer = await livePeer(parent, { inbound: "accept" });
  await parent.session.prompt("send build is green to planner");
  await parent.session.prompt("send build is green to planner");
  await parent.session.prompt("send build is red to planner");
  expect(results[0]).toMatch(/^Queued/);
  expect(results[1]).toMatch(
    /you sent this same text to "planner" within the last 10 minutes/,
  );
  expect(results[2]).toMatch(/^Queued/);
  expect(
    readdirSync(join(rootOf(parent), "inbox", peer.sessionId)),
  ).toHaveLength(2);

  const other = await livePeer(parent, { name: "reviewer" });
  await parent.session.prompt("send build is green to reviewer");
  expect(results[3]).toMatch(/^Queued/);
  expect(
    readdirSync(join(rootOf(parent), "inbox", other.sessionId)),
  ).toHaveLength(1);
});

test("two identical sends in one reply: the second is refused, so only one is queued", async () => {
  const parent = await parentSession({
    mode: "tui",
    respond: (context) => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") return done();
      const call = () =>
        fauxToolCall(
          "send_peer",
          { to: "planner", message: "build is green" },
          { id: randomUUID() },
        );
      return fauxAssistantMessage([call(), call()]);
    },
  });
  const peer = await livePeer(parent, { inbound: "accept" });
  await parent.session.prompt("go");
  const texts = parent.session.messages
    .filter((m) => m.role === "toolResult")
    .map((m) => textOf(m));
  expect(texts.filter((t) => t.startsWith("Queued"))).toHaveLength(1);
  expect(
    texts.filter((t) => t.includes("a repeat is not sent again")),
  ).toHaveLength(1);
  expect(
    readdirSync(join(rootOf(parent), "inbox", peer.sessionId)),
  ).toHaveLength(1);
});

test("a held message reaches the model only after the user delivers it from /peers, and then once", async () => {
  const settled = settles();
  const choices: string[] = [];
  const parent = await parentSession({
    mode: "tui",
    respond: done,
    extensions: [settled.factory],
    ui: {
      select: async (title: string) => {
        choices.push(title);
        return "Deliver";
      },
    },
  });
  await post(parent, "the plan is ready");
  await parent.session.prompt("go");
  expect(count(parent.requests, "the plan is ready")).toBe(0);
  expect(parent.statuses.get("skyr-peers")).toBe("peers: 1 held");

  const run = settled.next();
  await parent.session.prompt("/peers");
  await run;
  expect(choices[0]).toMatch(
    /from "planner" in "\/work\/planner":\n\nthe plan is ready/,
  );
  expect(inLast(parent.requests, "the plan is ready")).toBe(1);
  expect(textOf(parent.requests.at(-1)!.messages.at(-1)!)).toMatch(
    /Peer message from "planner".*not the user/,
  );
  expect(parent.statuses.has("skyr-peers")).toBe(false);
  expect(readdirSync(join(rootOf(parent), "inbox", ownId(parent)))).toEqual([]);
});

test("a held message the user drops never reaches the model", async () => {
  const parent = await parentSession({
    mode: "tui",
    respond: done,
    ui: { select: async () => "Drop" },
  });
  await post(parent, "drop me");
  await parent.session.prompt("go");
  await parent.session.prompt("/peers");
  await parent.session.prompt("again");
  expect(count(parent.requests, "drop me")).toBe(0);
});

test("an accepting session reads a message that arrives while a tool runs exactly once", async () => {
  let parent: Parent | undefined;
  const work = defineTool({
    name: "work",
    label: "work",
    description: "Does work.",
    parameters: Type.Object({}),
    async execute() {
      await post(parent!, "midway news");
      return { content: [{ type: "text", text: "worked" }], details: {} };
    },
  });
  parent = await parentSession({
    mode: "tui",
    respond: (context) =>
      context.messages.some((m) => m.role === "toolResult")
        ? done()
        : fauxAssistantMessage([fauxToolCall("work", {}, { id: "w" })]),
    customTools: [work],
  });
  await parent.session.prompt("/peers accept");
  await parent.session.prompt("go");
  await parent.session.waitForIdle();
  // In this run or a turn right after it, by how the scan and the instant faux model interleave
  expect(inLast(parent.requests, "midway news")).toBe(1);
  await parent.session.prompt("later");
  expect(inLast(parent.requests, "midway news")).toBe(1);
});

test("an accepting idle session starts a turn for a message, and its chain makes the next send carry one more hop", async () => {
  const settled = settles();
  const parent = await parentSession({
    mode: "tui",
    extensions: [settled.factory],
    respond: (context) => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") return done();
      if (textOf(last).includes("reply please"))
        return fauxAssistantMessage([
          fauxToolCall(
            "send_peer",
            { to: "planner", message: "on it" },
            { id: "s" },
          ),
        ]);
      return done();
    },
  });
  const peer = await livePeer(parent);
  await parent.session.prompt("/peers accept");
  const run = settled.next();
  await post(parent, "reply please", {
    hops: 3,
    from: { sessionId: peer.sessionId, name: "planner", cwd: "/work/planner" },
  });
  await parent.session.prompt("tick");
  await run;
  await parent.session.waitForIdle();
  const inbox = join(rootOf(parent), "inbox", peer.sessionId);
  const [file] = readdirSync(inbox);
  const sent: Frame = JSON.parse(readFileSync(join(inbox, file!), "utf8"));
  expect(sent.hops).toBe(4);
});

test("a message past the hop limit is refused and its user told", async () => {
  const parent = await parentSession({ mode: "tui", respond: done });
  await parent.session.prompt("/peers accept");
  await post(parent, "too far", { hops: 9 });
  await parent.session.prompt("go");
  expect(count(parent.requests, "too far")).toBe(0);
  expect(parent.notices.join("\n")).toMatch(/refused 1 message: it is hop 9/);
});

test("the policy a user sets is a session entry, so it outlives a reload", async () => {
  const parent = await parentSession({ mode: "tui", respond: done });
  await parent.session.prompt("/peers accept");
  await parent.session.reload();
  const own = JSON.parse(
    readFileSync(
      join(rootOf(parent), "sessions", `${ownId(parent)}.json`),
      "utf8",
    ),
  );
  expect(own.inbound).toBe("accept");
});

/** A parent whose model answers "reply please" with a `send_peer` to planner, and records results. */
async function replier(extensions: ExtensionFactory[] = []) {
  const results: string[] = [];
  const parent = await parentSession({
    mode: "tui",
    extensions,
    respond: (context) => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") {
        results.push(textOf(last));
        return done();
      }
      return textOf(last).includes("reply please")
        ? fauxAssistantMessage([
            fauxToolCall(
              "send_peer",
              { to: "planner", message: "on it" },
              { id: randomUUID() },
            ),
          ])
        : done();
    },
  });
  const peer = await livePeer(parent);
  await parent.session.prompt("/peers accept");
  return { parent, peer, results };
}

test("a send that would be the ninth in a chain is refused to the model, and the user's next prompt starts the chain over", async () => {
  const settled = settles();
  const { parent, peer, results } = await replier([settled.factory]);
  const run = settled.next();
  await post(parent, "reply please", {
    hops: 8,
    from: { sessionId: peer.sessionId, name: "planner", cwd: "/work/planner" },
  });
  await parent.session.prompt("tick");
  await run;
  await parent.session.waitForIdle();
  expect(results.at(-1)).toMatch(
    /message 9 in a chain of peer messages.*limit is 8/,
  );

  await parent.session.prompt("reply please");
  expect(results.at(-1)).toMatch(/Queued in "planner"'s inbox/);
});

test("a message vaka names as its user's starts the chain over as a typed prompt does; any other extension's does not", async () => {
  for (const [marked, want] of [
    [false, /message 9 in a chain of peer messages.*limit is 8/],
    [true, /Queued in "planner"'s inbox/],
  ] as const) {
    let sender: ExtensionAPI | undefined;
    const settled = settles();
    const { parent, peer, results } = await replier([
      settled.factory,
      (pi) => {
        sender = pi;
      },
    ]);
    const run = settled.next();
    await post(parent, "reply please", {
      hops: 8,
      from: {
        sessionId: peer.sessionId,
        name: "planner",
        cwd: "/work/planner",
      },
    });
    await parent.session.prompt("tick");
    await run;
    await parent.session.waitForIdle();

    const again = settled.next();
    if (marked)
      sender?.events.emit("vaka:user-message", { text: "reply please" });
    sender?.sendUserMessage("reply please", { deliverAs: "steer" });
    await again;
    await parent.session.waitForIdle();
    expect(results.at(-1), marked ? "marked" : "unmarked").toMatch(want);
  }
});

test("the 21st send since the user last typed is refused to the model", async () => {
  const results: string[] = [];
  const parent = await parentSession({
    mode: "tui",
    respond: (context) => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") results.push(textOf(last));
      return results.length < 21
        ? fauxAssistantMessage([
            fauxToolCall(
              "send_peer",
              { to: "planner", message: `n${results.length}` },
              { id: randomUUID() },
            ),
          ])
        : done();
    },
  });
  await livePeer(parent, { inbound: "accept" });
  await parent.session.prompt("go");
  expect(results.slice(0, 20).every((r) => r.startsWith("Queued"))).toBe(true);
  expect(results[20]).toMatch(
    /sent 20 peer messages since the user last typed/,
  );
});

test("after the user stops a run, an accepted message waits for their next prompt and goes in ahead of it", async () => {
  let entered: () => void = () => {};
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  const hang = defineTool({
    name: "hang",
    label: "hang",
    description: "Waits for the abort.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      entered();
      await new Promise((r) => signal?.addEventListener("abort", r));
      throw new Error("aborted");
    },
  });
  const parent = await parentSession({
    mode: "tui",
    customTools: [hang],
    respond: (context) =>
      textOf(context.messages.at(-1)!) === "first"
        ? fauxAssistantMessage([fauxToolCall("hang", {}, { id: "h" })])
        : done(),
  });
  await parent.session.prompt("/peers accept");
  const run = parent.session.prompt("first");
  await inside;
  await parent.session.abort();
  await run;
  const before = parent.requests.length;
  await post(parent, "while you were away");
  // The settle scan has run; a further scan finds the pause, not an idle session to wake
  await parent.session.prompt("/peers");
  expect(parent.requests.length).toBe(before);
  expect(parent.statuses.get("skyr-peers")).toBe(
    "peers: 1 waiting for your next prompt",
  );

  await parent.session.prompt("second");
  const last = parent.requests.at(-1)!;
  expect(inLast(parent.requests, "while you were away")).toBe(1);
  expect(textOf(last.messages.at(-1)!)).toBe("second");
});

test("an idle accepting session wakes for a message on its own, with no event from Pi", async () => {
  const settled = settles();
  const parent = await parentSession({
    mode: "tui",
    respond: done,
    extensions: [settled.factory],
  });
  await parent.session.prompt("/peers accept");
  const run = settled.next();
  await post(parent, "are you there");
  await run;
  expect(inLast(parent.requests, "are you there")).toBe(1);
});

test("moving in the tree to before an accept takes the session back to holding", async () => {
  const parent = await parentSession({ mode: "tui", respond: done });
  await parent.session.prompt("first");
  const before = parent.session.sessionManager.getLeafId()!;
  await parent.session.prompt("/peers accept");
  await parent.session.prompt("second");
  const recorded = () =>
    JSON.parse(
      readFileSync(
        join(rootOf(parent), "sessions", `${ownId(parent)}.json`),
        "utf8",
      ),
    ).inbound;
  expect(recorded()).toBe("accept");
  await parent.session.navigateTree(before);
  expect(recorded()).toBe("hold");
});

test("a held message too long to show is read in full before it can be delivered", async () => {
  const settled = settles();
  const selects: string[][] = [];
  const shown: string[] = [];
  const long = `${"intro ".repeat(300)}\nthe hidden part`;
  const parent = await parentSession({
    mode: "tui",
    respond: done,
    extensions: [settled.factory],
    ui: {
      select: async (_title: string, options: string[]) => {
        selects.push(options);
        return options[0];
      },
      editor: async (_title: string, text?: string) => {
        shown.push(text ?? "");
        return text;
      },
    },
  });
  await post(parent, long);
  await parent.session.prompt("go");
  const run = settled.next();
  await parent.session.prompt("/peers");
  await run;
  expect(selects).toEqual([
    ["Read it all", "Drop", "Keep held"],
    ["Deliver", "Drop", "Keep held"],
  ]);
  expect(shown).toEqual([long]);
  expect(inLast(parent.requests, "the hidden part")).toBe(1);
});
