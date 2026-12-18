import { AsyncLocalStorage } from "node:async_hooks";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// The poll stays in Node. A working document can shorten one pause, never
// supply an answer to a query. Ordinary callers and older extensions just poll.
const current = new AsyncLocalStorage<ObservationChange>();
const pending = new WeakMap<Socket, Map<string, AbortController>>();

export class ObservationChange {
  private readonly change = new AbortController();
  private disposed = false;
  private pollingOnly = false;
  private remove?: () => void;
  constructor(readonly pageId: string) {}

  run<T>(work: () => T): T {
    return current.run(this, work);
  }

  listen(socket: Socket, id: string, capabilities: readonly string[]) {
    if (this.disposed || this.remove) return false;
    this.pollingOnly = !capabilities.includes("observeChanges");
    if (this.pollingOnly) return false;
    const requests = pending.get(socket) ?? new Map<string, AbortController>();
    pending.set(socket, requests);
    requests.set(id, this.change);
    this.remove = () => requests.delete(id);
    return true;
  }

  dispose() {
    this.disposed = true;
    this.remove?.();
    this.remove = undefined;
  }

  async wait(ms: number, floor: number, signal: AbortSignal) {
    // Without wakeups, use the old 125 ms interval for long gaps. Keep
    // shorter initial polls, the remaining deadline and the long-wait budget.
    if (this.pollingOnly) ms = Math.min(ms, Math.max(125, floor));
    const started = performance.now();
    try {
      await delay(ms, undefined, { signal: AbortSignal.any([signal, this.change.signal]) });
    } catch (error) {
      signal.throwIfAborted();
      if (!this.change.signal.aborted || !(error instanceof Error) || error.name !== "AbortError")
        throw error;
      // Animated pages must not use up the whole call budget.
      const remaining = Math.min(floor, ms) - (performance.now() - started);
      if (remaining > 0) await delay(Math.ceil(remaining), undefined, { signal });
    }
  }
}

export function watchObservation(
  socket: Socket,
  id: string,
  pageId: string,
  capabilities: readonly string[]
) {
  const watch = current.getStore();
  if (!watch || watch.pageId !== pageId) return {};
  return watch.listen(socket, id, capabilities) ? { watchChanges: true } : {};
}

export function observationChanged(socket: Socket, id: string) {
  const requests = pending.get(socket);
  const control = requests?.get(id);
  requests?.delete(id);
  control?.abort();
}
