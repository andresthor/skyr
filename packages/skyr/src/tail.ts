import { closeSync, openSync, readSync, statSync } from "node:fs";

const TAIL_BYTES = 64 * 1024;

export interface Tail {
  /** The end of the file, starting on a whole line where it holds one. */
  readonly text: string;
  /** The file is longer than `text`. */
  readonly cut: boolean;
}

/**
 * A reader of the last 64 KiB of `path`, which reads again only once the file's size or mtime
 * has changed and otherwise returns the same object. A file that is gone or unreadable leaves
 * what was read last; undefined when nothing ever was.
 */
export function tailReader(path: string): () => Tail | undefined {
  let stamp: string | undefined;
  let last: Tail | undefined;
  return () => {
    try {
      const { size, mtimeMs } = statSync(path);
      const now = `${size} ${mtimeMs}`;
      if (now === stamp) return last;
      const fd = openSync(path, "r");
      try {
        const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
        const read = readSync(
          fd,
          buffer,
          0,
          buffer.length,
          size - buffer.length,
        );
        let text = buffer.toString("utf8", 0, read);
        const cut = size > TAIL_BYTES;
        if (cut) {
          const at = text.indexOf("\n");
          if (at >= 0 && at < text.length - 1) text = text.slice(at + 1);
        }
        last = { text, cut };
        stamp = now;
      } finally {
        closeSync(fd);
      }
    } catch {
      // A job dir is removed after a week; the box keeps what it showed
    }
    return last;
  };
}
