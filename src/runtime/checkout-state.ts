import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { gitPaths } from "../workspace/development-workspace.js";

export interface CheckoutState {
  head: string;
  branch: string;
  version: string;
  changed: number;
  paths: string[];
  partial: boolean;
}

/** A change detector, not a review digest. One Git query covers staged,
 * unstaged, untracked and committed changes. Re-editing an already dirty
 * path does not change its porcelain status, so include its file identity.
 * Never read ignored trees or hash every file of a large build. */
export async function checkoutState(directory: string): Promise<CheckoutState> {
  const status = await gitPaths(directory, [
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-renames",
    "--untracked-files=all"
  ]);
  const head = status.find((line) => line.startsWith("# branch.oid "))?.slice(13);
  const branch = status.find((line) => line.startsWith("# branch.head "))?.slice(14);
  if (!head || !branch) throw new Error("Git did not report a checkout revision");
  const hash = createHash("sha256").update(head).update(branch);
  const paths: string[] = [];
  for (const line of status) {
    if (line.startsWith("# ")) continue;
    hash.update("\0").update(line);
    // Porcelain v2: ordinary, unmerged or untracked. Keep whitespace in filenames.
    paths.push(
      line
        .split(" ")
        .slice(line.startsWith("1 ") ? 8 : line.startsWith("u ") ? 10 : 1)
        .join(" ")
    );
  }
  const limit = 128;
  const files = await Promise.all(
    paths.slice(0, limit).map(async (path) => {
      try {
        const info = await lstat(join(directory, path), { bigint: true });
        return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "deleted";
        throw error;
      }
    })
  );
  return {
    head,
    branch,
    version: hash.update(JSON.stringify(files)).digest("hex").slice(0, 16),
    changed: paths.length,
    paths: paths.slice(0, 6).map((path) => path.slice(0, 120)),
    partial: paths.length > limit
  };
}
