import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ProjectDataInvalidError } from "../domain/project-ledger.js";
import { atomicWriteDurable } from "../storage/atomic-file.js";
import { withFileLock } from "../storage/file-lock.js";
import { conflict } from "./development-errors.js";

export interface Draft {
  draftId: string;
  title?: string;
}
interface Index {
  version: 1;
  selected?: string;
  drafts: Draft[];
}

type Root = { developmentRoot: string };
const legacy = "original";
const invalid = () => new ProjectDataInvalidError("Direct 草稿索引无效，请先检查本机工作区。");

/** Paths are always recomputed from the owning project and Task. The old
 * unindexed checkout keeps its original directory and all of its edits. */
export function directDirectory(ports: Root, projectId: string, taskId: string, draftId = legacy) {
  const parts = draftId === legacy ? [projectId, taskId] : [projectId, taskId, draftId];
  const key = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return join(ports.developmentRoot, "direct", key);
}

function decode(value: string): Index {
  const data = JSON.parse(value) as { version?: unknown; selected?: unknown; drafts?: unknown } | null;
  if (data?.version !== 1 || !Array.isArray(data.drafts)) throw invalid();
  const ids = new Set<string>();
  const drafts: Draft[] = [];
  for (const value of data.drafts) {
    const draft = value as { draftId?: unknown; title?: unknown } | null;
    if (
      !draft ||
      typeof draft.draftId !== "string" ||
      (draft.draftId !== legacy && !/^[0-9a-f]{16}$/.test(draft.draftId)) ||
      ids.has(draft.draftId) ||
      (draft.title !== undefined && (typeof draft.title !== "string" || draft.title.length > 120))
    )
      throw invalid();
    ids.add(draft.draftId);
    drafts.push({ draftId: draft.draftId, ...(draft.title === undefined ? {} : { title: draft.title }) });
  }
  if (data.selected !== undefined && (typeof data.selected !== "string" || !ids.has(data.selected)))
    throw invalid();
  return { version: 1, drafts, selected: data.selected };
}

export function directDrafts(ports: Root, projectId: string, taskId: string) {
  const directory = (draft: Draft) => directDirectory(ports, projectId, taskId, draft.draftId);
  const original = directDirectory(ports, projectId, taskId);
  const path = original + ".drafts.json";
  const read = async (): Promise<Index> => {
    try {
      return decode(await readFile(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      if (!(await lstat(original)).isDirectory()) throw invalid();
      return { version: 1, selected: legacy, drafts: [{ draftId: legacy }] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { version: 1, drafts: [] };
    }
  };
  const write = async (index: Index) => {
    if (!index.drafts.length) return rm(path, { force: true });
    await atomicWriteDurable(path, JSON.stringify(index), { mode: 0o600 });
  };
  return {
    read,
    directory,
    async directories() {
      return (await read()).drafts.map(directory);
    },
    // Recovery through ensure_workspace happens outside the promotion lock.
    // Retire only the recorded source, without changing a newer selection.
    async retire(draftId: string) {
      await withFileLock(path, async () => {
        const index = await read();
        const source = index.drafts.find((d) => d.draftId === draftId);
        if (!source) return;
        try {
          await lstat(directory(source));
          throw conflict("已移交的 Direct 草稿仍在原目录，请核对工作树。", "direct_drift");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        index.drafts = index.drafts.filter((d) => d !== source);
        if (index.selected === draftId) delete index.selected;
        await write(index);
      });
    },
    async withSelected<T>(draftId: string, operation: (directory: string) => Promise<T>) {
      return withFileLock(path, async () => {
        const index = await read();
        const draft = index.drafts.find((item) => item.draftId === draftId);
        if (!draft || index.selected !== draftId)
          throw conflict("Direct 草稿已切换，请先核对当前工作。", "direct_missing");
        return operation(directory(draft));
      });
    },
    async close(preflight: boolean, closeOne: (directory: string, checkOnly: boolean) => Promise<void>) {
      if (!(await read()).drafts.length) return;
      await withFileLock(path, async () => {
        const index = await read();
        // A cancellation for any dirty sibling must leave every draft intact.
        for (const draft of index.drafts) await closeOne(directory(draft), true);
        if (preflight) return;
        for (const draft of [...index.drafts]) {
          await closeOne(directory(draft), false);
          index.drafts.shift();
          if (index.selected === draft.draftId) delete index.selected;
          await write(index);
        }
      });
    },
    async use<T extends { development?: unknown } & Record<string, unknown>>(
      input: Record<string, unknown>,
      action: (directory: string, draft: Draft, creating: boolean) => Promise<T>
    ) {
      return withFileLock(path, async () => {
        const index = await read();
        const open = input.action === "direct";
        if (input.draftId !== undefined && (typeof input.draftId !== "string" || !input.draftId.trim()))
          throw new ProjectDataInvalidError("Direct 草稿 ID 无效");
        const id = input.draftId ?? index.selected;
        if (input.title !== undefined && (!open || id === "list"))
          throw new ProjectDataInvalidError("仅在打开草稿时可提供标题");
        // Before draft indexes existed, a crash after moving the original
        // checkout could leave only a pending development record on disk.
        if (input.action === "promote_direct" && !index.drafts.length && (id === undefined || id === legacy))
          return action(original, { draftId: legacy }, false);
        if (open && id === "list") return { drafts: index.drafts, selected: index.selected };
        const fresh = open && (id === "new" || id === undefined);
        const draft: Draft | undefined = fresh
          ? { draftId: randomBytes(8).toString("hex") }
          : index.drafts.find((d) => d.draftId === id);
        if (!draft || (!open && id !== index.selected))
          throw conflict("请先用 direct 选择本会话中的对应 Direct 草稿。", "direct_missing");
        if (input.title !== undefined) {
          if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 120)
            throw new ProjectDataInvalidError("Direct 草稿标题需要 1 至 120 个字符");
          draft.title = input.title.trim();
        }
        // Journal ownership before Git creates any files. A crash cannot
        // orphan a dirty checkout or silently select a different draft.
        if (fresh) {
          index.drafts.push(draft);
          await write(index);
        } else if (draft.draftId === legacy && input.action === "promote_direct") {
          await write(index);
        }
        let result: T;
        try {
          result = await action(directory(draft), draft, fresh);
        } catch (error) {
          if (fresh) {
            try {
              await lstat(directory(draft));
            } catch (missing) {
              if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing;
              index.drafts.pop();
              await write(index);
            }
          }
          throw error;
        }
        if (input.action === "promote_direct" && result.development) {
          index.drafts = index.drafts.filter((d) => d !== draft);
          delete index.selected;
          await write(index);
        } else if (open && (index.selected !== draft.draftId || input.title !== undefined)) {
          index.selected = draft.draftId;
          await write(index);
        }
        return open || result.development ? { ...result, drafts: index.drafts } : result;
      });
    }
  };
}
