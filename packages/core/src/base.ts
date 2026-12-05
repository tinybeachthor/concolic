// A copy of the project as it was at another revision, so that two versions of
// a target can run side by side (see versions.ts). It lives in
// .concolic/base/<commit>: inside the project, so that what the copy imports
// from node_modules is found by walking up, as for the project itself.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { mergeBase, repoRootOf } from "./diff.ts";

/** copies kept in .concolic/base, newest first */
const KEPT = 4;

export interface BaseCopy {
  /** the commit the copy is of: where HEAD and the revision asked for parted */
  sha: string;
  /** the work tree the target belongs to, and the copy of it at `sha` */
  headRoot: string;
  baseRoot: string;
}

/**
 * The copy of the revision `base` as HEAD's branch left it, made once per
 * commit and kept (the newest few are). Written aside and renamed, so a
 * process that finds it sees all of it.
 */
export function copyBase(base: string, opts: { cwd: string; projectRoot?: string }): BaseCopy {
  const repoRoot = repoRootOf(opts.cwd);
  const sha = mergeBase(base, opts.cwd);
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`no commit for ${base}`);
  const dir = path.join(opts.projectRoot ?? repoRoot, ".concolic", "base");
  const dest = path.join(dir, sha);
  if (existsSync(dest)) {
    const now = new Date();
    utimesSync(dest, now, now);
  } else {
    mkdirSync(dir, { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
    try {
      const tar = execFileSync("git", ["-C", repoRoot, "archive", "--format=tar", sha], { maxBuffer: 1 << 29 });
      execFileSync("tar", ["-x", "-C", tmp], { input: tar });
      renameSync(tmp, dest);
    } catch (e) {
      // another process made it first, or it cannot be made
      if (!existsSync(dest)) throw e;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  prune(dir, sha);
  return { sha, headRoot: repoRoot, baseRoot: dest };
}

function prune(dir: string, keep: string): void {
  const copies = readdirSync(dir)
    .filter((x) => /^[0-9a-f]{40,64}$/.test(x) && x !== keep)
    .map((x) => ({ x, t: statSync(path.join(dir, x)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { x } of copies.slice(KEPT - 1)) rmSync(path.join(dir, x), { recursive: true, force: true });
}
