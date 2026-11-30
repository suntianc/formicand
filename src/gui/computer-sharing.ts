import type { ComputerWindow } from "./computer-use.js";
import { ComputerUseError } from "./computer-action.js";

export interface SharedTarget {
  pid: number;
  bundleId: string;
  windowId?: number;
}
export type ProjectWindow = (
  signal: AbortSignal,
  slot: number,
  ended: (userStopped: boolean) => void,
  window?: ComputerWindow
) => Promise<SharedTarget | null>;
export function includesWindow(target: SharedTarget, window: ComputerWindow) {
  return (
    target.pid === window.pid &&
    target.bundleId === window.bundleId &&
    (target.windowId === undefined || target.windowId === window.windowId)
  );
}

/** Projection lifetimes are independent of the host's human-approved access policy. */
export class ComputerSharing {
  private readonly entries = new Map<
    AbortController,
    { slot: number; target?: SharedTarget; manual: boolean }
  >();
  get count() {
    return [...this.entries.values()].filter((entry) => entry.target).length;
  }
  constructor(private readonly userStopped: (target: SharedTarget) => void) {}
  async open(project: ProjectWindow, window?: ComputerWindow, lifetime?: AbortSignal) {
    if (window && [...this.entries.values()].some(({ target }) => target && includesWindow(target, window)))
      return { shared: true };
    if (!window && [...this.entries.values()].some((entry) => entry.manual && !entry.target))
      throw new ComputerUseError(409, "共享选择器已打开");
    const controller = new AbortController();
    const used = new Set([...this.entries.values()].map((e) => e.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    this.entries.set(controller, { slot, manual: !window });
    const abort = () => {
      controller.abort();
      ended(false);
    };
    const ended = (userStopped: boolean) => {
      lifetime?.removeEventListener("abort", abort);
      const selected = this.entries.get(controller)?.target;
      this.entries.delete(controller);
      if (selected && userStopped) this.userStopped(selected);
    };
    lifetime?.addEventListener("abort", abort, { once: true });
    try {
      if (lifetime?.aborted) abort();
      const target = await project(controller.signal, slot, ended, window);
      if (!target || !this.entries.has(controller)) {
        ended(false);
        return { shared: false };
      }
      this.entries.set(controller, { slot, target, manual: !window });
      return { shared: true };
    } catch (error) {
      abort();
      throw error;
    }
  }
  stop() {
    for (const controller of this.entries.keys()) controller.abort();
    this.entries.clear();
  }
}
