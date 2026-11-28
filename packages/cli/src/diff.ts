// Lines changed since a base revision, from `git diff`.
import { execFileSync } from "node:child_process";
import path from "node:path";

export type LineRange = [first: number, last: number];

/** absolute file path -> changed line ranges (new side) */
export type ChangedLines = Map<string, LineRange[]>;

/**
 * Parses `git diff --unified=0` output. A pure deletion marks the line after
 * it, so code around removed lines still counts as changed.
 */
export function parseUnifiedDiff(text: string, root: string): ChangedLines {
  const out: ChangedLines = new Map();
  let file: string | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      file = p === "/dev/null" ? undefined : path.resolve(root, p.replace(/^b\//, ""));
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m || !file) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const range: LineRange = count === 0 ? [Math.max(1, start), Math.max(1, start)] : [start, start + count - 1];
    const list = out.get(file) ?? [];
    list.push(range);
    out.set(file, list);
  }
  return out;
}

/** changes between the merge base with `base` and the working tree */
export function changedLines(base: string, cwd: string): ChangedLines {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  const root = git("rev-parse", "--show-toplevel").trim();
  const mergeBase = git("merge-base", "HEAD", base).trim();
  return parseUnifiedDiff(git("diff", "--unified=0", "--no-color", "--no-ext-diff", mergeBase), root);
}

/** merges ranges closer than `gap` lines (one focus per region of change) */
export function mergeRanges(ranges: LineRange[], gap = 3): LineRange[] {
  const s = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: LineRange[] = [];
  for (const r of s) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + gap) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}
