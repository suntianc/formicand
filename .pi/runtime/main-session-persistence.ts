import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractInboxReceipts, inboxReceiptKey } from "../../dist/src/runtime/main-inbox-delivery.js";
import {
  ensureMainContext,
  mainContextPaths,
  persistMainSessionContext,
  updateMainContextRuntime
} from "../../dist/src/runtime/main-context.js";
export function createMainSessionPersistence(workspaceRoot: string, taskId: string, mainRunId: string) {
  let mainContext: ReturnType<typeof mainContextPaths> | undefined;
  const CONTEXT_PERSIST_INTERVAL_MS = 5_000;
  const CONTEXT_PERSIST_ENTRY_THRESHOLD = 10;
  let lastPersistedBranch:
    { length: number; lastEntryId: string | undefined; compactionCount: number; atMs: number } | undefined;
  let lastPersistedUserEntryId: string | undefined;
  let persistedReceiptKeys = new Set<string>();
  const countCompactions = (branch: SessionEntry[]): number => {
    let count = 0;
    for (const entry of branch) if (entry.type === "compaction") count += 1;
    return count;
  };
  const latestUserEntryId = (branch: SessionEntry[]): string | undefined => {
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (entry.type === "message" && entry.message.role === "user") return entry.id;
    }
    return undefined;
  };
  const receiptKeysFor = (items: unknown[]): string[] =>
    extractInboxReceipts(items, taskId, mainRunId).map(inboxReceiptKey);
  const persistSessionContext = async (
    ctx: Pick<ExtensionContext, "sessionManager">,
    options: { force: boolean }
  ): Promise<void> => {
    if (!mainContext) return;
    const branch = ctx.sessionManager.getBranch();
    const length = branch.length;
    const lastEntryId = branch.at(-1)?.id;
    const compactionCount = countCompactions(branch);
    const userEntryId = latestUserEntryId(branch);
    const branchReceipts = receiptKeysFor(branch);
    const hasUnpersistedReceipt = branchReceipts.some((key) => !persistedReceiptKeys.has(key));
    const unchanged =
      lastPersistedBranch !== undefined &&
      lastPersistedBranch.length === length &&
      lastPersistedBranch.lastEntryId === lastEntryId &&
      lastPersistedBranch.compactionCount === compactionCount;
    if (unchanged && !hasUnpersistedReceipt) return;
    if (!options.force && lastPersistedBranch !== undefined) {
      const userChanged = userEntryId !== lastPersistedUserEntryId;
      const compactionChanged = compactionCount !== lastPersistedBranch.compactionCount;
      const intervalElapsed = Date.now() - lastPersistedBranch.atMs >= CONTEXT_PERSIST_INTERVAL_MS;
      const entryThresholdReached =
        Math.abs(length - lastPersistedBranch.length) >= CONTEXT_PERSIST_ENTRY_THRESHOLD;
      if (
        !hasUnpersistedReceipt &&
        !userChanged &&
        !compactionChanged &&
        !intervalElapsed &&
        !entryThresholdReached
      )
        return;
    }
    try {
      await persistMainSessionContext(mainContext, branch);
    } catch (error) {
      // A partial write (e.g. messages.json replaced before state.json throws)
      // makes the in-memory cache stale relative to disk; invalidate so the next
      // context pass rebuilds messages.json before acknowledging any receipt.
      lastPersistedBranch = undefined;
      lastPersistedUserEntryId = undefined;
      persistedReceiptKeys = new Set();
      throw error;
    }
    lastPersistedBranch = { length, lastEntryId, compactionCount, atMs: Date.now() };
    lastPersistedUserEntryId = userEntryId;
    persistedReceiptKeys = new Set(branchReceipts);
  };
  let runtimeWrites = Promise.resolve();
  const updateRuntime = (patch: Parameters<typeof updateMainContextRuntime>[1]) => {
    runtimeWrites = runtimeWrites
      .then(async () => {
        await updateMainContextRuntime(mainContext ?? mainContextPaths(workspaceRoot, taskId), patch);
      })
      .catch((error) => {
        console.warn(
          "[formicand] Main runtime snapshot write failed",
          error instanceof Error ? error.name : typeof error
        );
      });
    return runtimeWrites;
  };
  return {
    persistSessionContext,
    updateRuntime,
    receiptKeysFor,
    get receipts() {
      return persistedReceiptKeys;
    },
    get pendingWrites() {
      return runtimeWrites;
    },
    get paths() {
      return mainContext;
    },
    async initialize() {
      mainContext = mainContextPaths(workspaceRoot, taskId);
      await ensureMainContext(mainContext);
    }
  };
}
