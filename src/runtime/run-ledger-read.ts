import { readFile } from "node:fs/promises";

type LedgerEvent = Record<string, unknown> & {
  type: string;
  occurredAt?: string;
  callId?: string;
  payload?: {
    queuedWhilePaused?: boolean;
    retryScheduled?: boolean;
    state?: string;
    modelSelection?: { model?: unknown; connectionId?: unknown; thinkingLevel?: unknown };
  };
};

export async function readRunLedger(path: string): Promise<LedgerEvent[]> {
  const rows: LedgerEvent[] = [];
  const content = await readFile(path, "utf8");
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event.type === "string") rows.push(event);
      // eslint-disable-next-line no-restricted-syntax -- an incomplete JSONL line is skipped, and later complete records remain readable
    } catch {
      continue;
    }
  }
  return rows;
}

/** History, statistics and progress share the same ledger snapshot within a detail request. */
export function requestLedgers(): typeof readRunLedger {
  const reads = new Map<string, ReturnType<typeof readRunLedger>>();
  return (path) => {
    let result = reads.get(path);
    if (!result) {
      result = readRunLedger(path);
      reads.set(path, result);
    }
    return result;
  };
}
