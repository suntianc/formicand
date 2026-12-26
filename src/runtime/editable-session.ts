import type { FileEntry, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { open } from "node:fs/promises";
import { whenMissing } from "../platform/missing-file.js";
import { visitLines } from "./runtime-log-window.js";

interface Link {
  parentId: string | null;
  match: boolean | TypeError;
}

function sessionLine(bytes: Buffer): FileEntry | undefined {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    // Pi ignores malformed records, including an unfinished last line.
    if (!(error instanceof SyntaxError)) throw error;
  }
}

/**
 * The first entry on the active branch that `matches`, as SessionManager's
 * getBranch().find() would return it, without loading Pi or holding the
 * transcript: only parent links and match results outlive each line.
 */
export async function scanEditableBranch(file: string, matches: (entry: SessionEntry) => boolean) {
  const handle = await open(file, "r").catch(whenMissing(undefined));
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    if (!size) return;
    const invalid = () => new Error(`Session file is not a valid pi session: ${file}`);
    let header: SessionHeader | undefined;
    const links = new Map<string, Link>();
    let leaf: string | null = null;
    await visitLines(handle, 0, size, (bytes) => {
      const entry = sessionLine(bytes);
      if (!entry) return;
      if (!header) {
        if (entry.type !== "session" || typeof entry.id !== "string") throw invalid();
        header = entry;
        return;
      }
      if (entry.type === "session") return;
      let match: Link["match"];
      try {
        match = matches(entry);
      } catch (error) {
        // getBranch().find() never examines malformed messages on discarded branches
        // or after a successful match. Defer their errors until the path is known.
        if (!(error instanceof TypeError)) throw error;
        match = error;
      }
      links.set(entry.id, { parentId: entry.parentId, match });
      leaf = entry.id;
    });
    if (!header) throw invalid();
    // Walking from the leaf to the root, the last match seen is the oldest one.
    let found: string | TypeError | undefined;
    while (leaf) {
      const link = links.get(leaf);
      if (!link) break;
      links.delete(leaf);
      if (link.match) found = link.match === true ? leaf : link.match;
      leaf = link.parentId;
    }
    if (found instanceof TypeError) throw found;
    return { sessionId: header.id, entryId: found };
  } finally {
    await handle.close();
  }
}
