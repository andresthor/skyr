// Two turns and a tool call, all over well inside one poll of the parent.
import { renameSync, writeFileSync } from "node:fs";

const dir = process.argv[2];
const write = (name, data) => {
  const temp = `${dir}/${name}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify({ v: 1, ...data }));
  renameSync(temp, `${dir}/${name}`);
};
write("activity.json", {
  id: "spec",
  turns: 2,
  toolCalls: 1,
  activity: "read",
  tokens: 1_234,
  now: Date.now(),
});
write("result.json", {
  status: "done",
  text: "THE ANSWER",
  description: "quick",
  usage: { input: 3, output: 5, totalTokens: 1_234 },
});
process.exit(0);
