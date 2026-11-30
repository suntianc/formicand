import { readFile, rm } from "node:fs/promises";
import { z } from "zod";
import { atomicWrite } from "../storage/atomic-file.js";
import type { ComputerDriver, ComputerUse } from "../gui/computer-use.js";

const stored = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  backendId: z.string(),
  receipt: z.string().regex(/^[0-9a-f]{64}$/),
  paused: z.boolean().optional()
});
/** The disk record is committed only after local authentication. Its matching Keychain entry
 * is scoped to the backend identity and can be downgraded without authenticating again. */
export class ComputerConsent {
  private record?: z.infer<typeof stored>;
  private restoreIssue?: "upgrade_required" | "keychain_unavailable";
  private tail: Promise<unknown> = Promise.resolve();
  private intent = 0;
  constructor(
    private file: string,
    private backendId: string,
    private native: ComputerDriver["windowConsent"],
    private computer: ComputerUse,
    private currentReceipt: () => string | undefined
  ) {}
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result;
    return result;
  }
  restore(retry = false) {
    const intent = this.intent;
    return this.serial(async () => {
      if (!this.native || (retry && this.restoreIssue !== "keychain_unavailable")) return;
      this.restoreIssue = undefined;
      let raw: string;
      try {
        raw = await readFile(this.file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const record = stored.safeParse(JSON.parse(raw));
      if (!record.success || record.data.backendId !== this.backendId) return;
      this.record = record.data;
      if (record.data.version === 1) {
        this.restoreIssue = "upgrade_required";
        return;
      }
      let state;
      try {
        state = await this.native("check", this.backendId, record.data.receipt);
      } catch (error) {
        this.restoreIssue = "keychain_unavailable";
        throw error;
      }
      if (state !== "absent" && intent === this.intent) {
        this.computer.configurePolicy({ enabled: true, mode: "control" });
        if (state === "paused" || record.data.paused) this.computer.takeOver();
      }
    });
  }
  private async restrictRecord(disable: boolean) {
    const record = this.record;
    const native = this.native;
    if (!record || !native) return;
    if (!disable) record.paused = true;
    // Either store can block restoration. Always attempt both before reporting an I/O failure.
    const writes: Promise<unknown>[] = [
      disable
        ? rm(this.file, { force: true })
        : atomicWrite(this.file, JSON.stringify(record), { mode: 0o600 })
    ];
    if (record.version === 2)
      writes.push(native(disable ? "forget" : "pause", this.backendId, record.receipt));
    const outcomes = await Promise.allSettled(writes);
    for (const result of outcomes) if (result.status === "rejected") throw result.reason;
    if (disable) {
      this.record = undefined;
      this.restoreIssue = undefined;
    }
  }
  async request(input: unknown, run: (input: unknown) => Promise<unknown>) {
    const native = this.native;
    if (!native || !input || typeof input !== "object") return run(input);
    const msg = input as Record<string, unknown>;
    const type = msg.operation;
    if (type === "retry-consent" && Object.keys(msg).length === 1) {
      await this.restore(true);
      return this.computer.access();
    }
    if (type === "access" && Object.keys(msg).length === 1 && this.restoreIssue)
      return { ...this.computer.access(), consentRestoreIssue: this.restoreIssue };
    const isPolicy =
      type === "policy" &&
      typeof msg.enabled === "boolean" &&
      (msg.mode === "observe" || msg.mode === "control") &&
      Object.keys(msg).every((k) => ["operation", "enabled", "mode"].includes(k));
    const isCommand = Object.keys(msg).length === 1;
    const enabling =
      (isPolicy && msg.enabled === true && msg.mode === "control") || (type === "resume-policy" && isCommand);
    const disabling = isPolicy && !enabling;
    const pausing = isCommand && (type === "pause" || type === "end");
    if (!enabling && !disabling && !pausing) return run(input);
    const intent = ++this.intent;
    if (enabling) {
      const proof = this.currentReceipt();
      // Human grants obtained through the legacy endpoint stay process-local.
      if (!proof) return run(input);
      return this.serial(async () => {
        const stillCurrent = () => intent === this.intent && proof === this.currentReceipt();
        const cancelled = () => new Error("窗口授权操作已取消");
        if (!stillCurrent()) throw cancelled();
        const state = await native("commit", this.backendId, proof);
        if (state !== "active") throw Error("保存的授权已失效，请重新开启窗口访问");
        this.record = { version: 2, backendId: this.backendId, receipt: proof };
        if (!stillCurrent()) throw cancelled();
        await atomicWrite(this.file, JSON.stringify(this.record), { mode: 0o600 });
        if (!stillCurrent()) throw cancelled();
        this.restoreIssue = undefined;
        try {
          return await run(input);
        } catch (error) {
          if (stillCurrent()) {
            this.computer.takeOver();
            await this.restrictRecord(false);
          }
          throw error;
        }
      });
    }
    // Block input now, then persist revocation or pause before acknowledging the request.
    const applied = run(input);
    // Reserve the queue position before yielding. A later retry must see this pause or revocation.
    const persisted = this.serial(async () => {
      await applied;
      await this.restrictRecord(disabling);
    });
    const [result] = await Promise.all([applied, persisted]);
    return result;
  }
}
