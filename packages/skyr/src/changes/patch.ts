/** Git's patch of one file as the lines Pi's `renderDiff` reads. */

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface Line {
  mark: " " | "+" | "-";
  /** In the old file, or in the new one for an added line. */
  number: number;
  text: string;
}

/** Why a patch of one file has no lines. */
function without(rows: readonly string[]): string {
  if (rows.some((row) => row.startsWith("Binary files ")))
    return "a binary file: no lines to show";
  if (rows.some((row) => row.startsWith("old mode ")))
    return "only its permissions changed";
  if (rows.some((row) => /^(new|deleted) file mode /.test(row)))
    return "an empty file";
  return "no difference";
}

/**
 * `+12 text`, `-12 text`, ` 12 text`, and ` ... ` between hunks; for a patch without hunks, one
 * line that says why. The text is the file's own, not sanitized.
 */
export function numbered(patch: string): string[] {
  const rows = patch.split("\n");
  const hunks: Line[][] = [];
  let widest = 0;
  for (let i = 0; i < rows.length; i++) {
    const head = HUNK.exec(rows[i] ?? "");
    if (!head) continue;
    let before = Number(head[1]);
    let after = Number(head[3]);
    let beforeLeft = Number(head[2] ?? 1);
    let afterLeft = Number(head[4] ?? 1);
    // One past the hunk, which is what Pi pads to when the hunk ends the file
    widest = Math.max(widest, before + beforeLeft, after + afterLeft);
    const lines: Line[] = [];
    // By the header's counts: a file's own line may read like any line of a patch
    while ((beforeLeft > 0 || afterLeft > 0) && i + 1 < rows.length) {
      const row = rows[++i] ?? "";
      // "\ No newline at end of file"
      if (row.startsWith("\\")) continue;
      const text = row.slice(1).replace(/\r$/, "");
      if (row.startsWith("-")) {
        lines.push({ mark: "-", number: before++, text });
        beforeLeft--;
      } else if (row.startsWith("+")) {
        lines.push({ mark: "+", number: after++, text });
        afterLeft--;
      } else {
        lines.push({ mark: " ", number: before++, text });
        after++;
        beforeLeft--;
        afterLeft--;
      }
    }
    hunks.push(lines);
  }
  if (hunks.length === 0) return [without(rows)];
  const pad = String(widest).length;
  return hunks.flatMap((lines, i) => [
    ...(i > 0 ? [` ${" ".repeat(pad)} ...`] : []),
    ...lines.map(
      ({ mark, number, text }) =>
        `${mark}${String(number).padStart(pad)} ${text}`,
    ),
  ]);
}
