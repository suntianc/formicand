import { join } from "node:path";
import type { DevelopmentRecord, MergeConfig } from "../domain/project-development.js";
import type { DevelopmentMerge, MergeCheck } from "../domain/development-merge.js";
import type { ReviewCandidate } from "../domain/development-review.js";
import { id } from "../domain/types.js";
import { git } from "../workspace/development-workspace.js";
import {
  commitExists,
  mergeCandidate,
  removeMergeSite,
  runMergeChecks,
  targetTip
} from "../workspace/project-merge.js";
import { conflict } from "./development-errors.js";

/** One local invocation, consumed by its own merge only. Nothing from an HTTP body
 * or the shared database can supply a pass. The actual commit that was checked is
 * what gets published, including its parents. No general shell result cache. */
export interface QuickVerification {
  repository: string;
  target: string;
  candidate: ReviewCandidate;
  combined?: { status: "merged"; baseCommit: string; mergeCommit: string };
  checks: MergeCheck[];
}

/** Verify once in the same clean combined checkout when its tree is also the
 * candidate's tree. A moving target invalidates this optimization. */
export async function verifyQuick(
  root: string,
  config: MergeConfig,
  record: DevelopmentRecord,
  candidate: ReviewCandidate,
  checks: MergeCheck[],
  attempt = id("verify")
): Promise<QuickVerification> {
  const { repository, targetBranch: target } = config;
  if (!checks.length) throw conflict("自查需要可执行的 mergeChecks", "merge_checks_missing");
  const directory = join(root, "merges", attempt);
  try {
    const combined = await mergeCandidate({
      repository,
      directory,
      targetBranch: target,
      candidate: candidate.commit
    });
    if (combined.status !== "merged") throw conflict(combined.detail, "merge_preparation_failed");
    const identical =
      combined.baseCommit === record.baseline.commit &&
      (await git(directory, ["rev-parse", "HEAD^{tree}"])) === candidate.tree;
    // If the target was already ahead, verify the author's commit in isolation.
    // The project queue then validates its combination with the new target separately.
    if (!identical) await git(directory, ["checkout", "--detach", candidate.commit]);
    const results = await runMergeChecks(directory, checks);
    const failed = results.find((check) => check.exitCode !== 0);
    if (failed)
      throw conflict(
        `自查失败，目标未更新：${failed.name} (${failed.command}) exit ${failed.exitCode}\n${failed.output}`,
        "quick_check_failed"
      );
    if (!(await checkedCommitIntact(directory, identical ? combined.mergeCommit : candidate.commit)))
      throw conflict("检查改变了组合版本，不能作为自查证据", "review_candidate_dirty");
    return { repository, target, candidate, ...(identical ? { combined } : {}), checks: results };
  } finally {
    await removeMergeSite(repository, directory);
  }
}

/** Disposable setup files are fine. The command must leave tracked files and the index intact. */
export async function checkedCommitIntact(directory: string, commit: string) {
  return (
    (await git(directory, ["rev-parse", "HEAD"])) === commit &&
    !(await git(directory, ["status", "--porcelain", "--untracked-files=no"]))
  );
}
export function sameMergeTarget(before: MergeConfig, after: MergeConfig) {
  return (
    before.repository === after.repository &&
    before.targetBranch === after.targetBranch &&
    before.executionBackendId === after.executionBackendId
  );
}

/** Reject a waiting operation claimed by another process, changed commands,
 * another accepted tree, and a target that advanced during the checks. */
export async function matchesVerification(
  verification: QuickVerification,
  config: MergeConfig,
  merge: DevelopmentMerge
) {
  const { candidate, combined, checks, repository, target } = verification;
  return (
    combined !== undefined &&
    config.repository === repository &&
    config.targetBranch === target &&
    merge.targetBranch === target &&
    merge.acceptance.channel === "self" &&
    merge.acceptance.approvedCommit === candidate.commit &&
    merge.candidate.commit === candidate.commit &&
    merge.candidate.tree === candidate.tree &&
    checks.length === merge.checks.length &&
    checks.every(
      (check, index) =>
        check.exitCode === 0 &&
        check.command === merge.checks[index].command &&
        check.name === merge.checks[index].name
    ) &&
    (await targetTip(repository, target)) === combined.baseCommit &&
    (await commitExists(repository, combined.mergeCommit))
  );
}
