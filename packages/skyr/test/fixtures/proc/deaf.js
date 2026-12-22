// Closes its end of stdin and lives until SIGTERM, so a write to it meets a broken pipe.
import { closeSync, renameSync, writeFileSync } from "node:fs";

const dir = process.argv[2];
const write = (name, data) => {
  const temp = `${dir}/${name}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify({ v: 1, ...data }));
  renameSync(temp, `${dir}/${name}`);
};
process.on("SIGTERM", () => {
  write("result.json", {
    status: "aborted",
    description: "deaf",
    usage: { input: 0, output: 0, totalTokens: 0 },
  });
  process.exit(0);
});
closeSync(0);
write("activity.json", {
  id: "spec",
  turns: 1,
  toolCalls: 0,
  tokens: 0,
  now: Date.now(),
});
setInterval(() => {}, 100);
