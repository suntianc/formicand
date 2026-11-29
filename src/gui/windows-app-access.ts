import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { atomicWriteSync } from "../storage/atomic-file.js";
import { ComputerUseError } from "./computer-action.js";
import type { ComputerWindow } from "./computer-use.js";

type Mode = "observe" | "control";
type Saved = { key: string; application: string; mode: Mode };
type Request = Saved & { id: string; taskId: string; target: ComputerWindow; expires: number };
export type AppDecision = "once" | "remember" | "deny";

/** Saved app decisions become usable only inside a freshly authenticated native process. */
export class WindowsAppAccess {
  private saved?: Saved[];
  private pending = new Map<string, Request>();
  private once = new Map<string, Request>();
  private denied = new Map<string, Request>();

  constructor(private readonly file?: string) {}

  private remembered() {
    if (this.saved) return this.saved;
    if (!this.file || !existsSync(this.file)) return (this.saved = []);
    if (statSync(this.file).size > 65536) throw new Error("应用许可文件过大");
    const entries: unknown = JSON.parse(readFileSync(this.file, "utf8"));
    if (
      !Array.isArray(entries) ||
      entries.length > 128 ||
      !entries.every((entry: unknown) => {
        if (!entry || typeof entry !== "object") return false;
        const item = entry as Partial<Saved>;
        return (
          typeof item.key === "string" &&
          /^[0-9a-f]{64}$/.test(item.key) &&
          typeof item.application === "string" &&
          item.application.length <= 260 &&
          (item.mode === "control" || item.mode === "observe")
        );
      })
    )
      throw new Error("应用许可文件格式无效");
    return (this.saved = entries as Saved[]);
  }
  private save(entries: Saved[]) {
    if (entries.length > 128) throw new Error("已记住的应用过多");
    if (!this.file) throw new Error("此主机无法保存应用许可");
    atomicWriteSync(this.file, JSON.stringify(entries), { mode: 0o600 });
    this.saved = entries;
  }
  private prune() {
    for (const collection of [this.pending, this.once, this.denied])
      for (const [id, entry] of collection) if (entry.expires <= Date.now()) collection.delete(id);
  }
  reset(taskId?: string) {
    for (const collection of [this.pending, this.once, this.denied])
      for (const [id, entry] of collection) if (!taskId || entry.taskId === taskId) collection.delete(id);
  }
  status() {
    this.prune();
    return {
      pending: [...this.pending.values()].map(({ id, application, mode, taskId, target }) => ({
        id,
        application,
        mode,
        taskId,
        title: target.title
      })),
      remembered: this.remembered().map((entry) => ({ ...entry }))
    };
  }
  begin(taskId: string, pid: number, windowId: number, mode: Mode) {
    for (const group of [this.pending, this.once, this.denied])
      for (const [id, r] of group)
        if (
          r.taskId === taskId &&
          (r.target.pid !== pid || r.target.windowId !== windowId || r.mode !== mode)
        )
          group.delete(id);
  }
  request(id: string) {
    this.prune();
    const entry = this.pending.get(id);
    if (!entry) throw new ComputerUseError(409, "应用授权请求已过期", "stale_app_request");
    return entry;
  }
  decide(id: string, decision: AppDecision) {
    const request = this.request(id);
    if (decision === "remember") {
      const { key, application, mode } = request;
      this.save([...this.remembered().filter((entry) => entry.key !== key), { key, application, mode }]);
    }
    if (decision === "once") this.once.set(id, request);
    if (decision === "deny") this.denied.set(id, request);
    this.pending.delete(id);
  }
  forget(key: string) {
    this.save(this.remembered().filter((entry) => entry.key !== key));
    this.reset();
  }
  select(key: string, target: ComputerWindow, taskId: string, mode: Mode) {
    this.prune();
    this.begin(taskId, target.pid, target.windowId, mode);
    if (
      this.remembered().some(
        (entry) => entry.key === key && (entry.mode === "control" || entry.mode === mode)
      )
    )
      return;
    const matches = (entry: Request) =>
      entry.key === key &&
      entry.mode === mode &&
      entry.taskId === taskId &&
      entry.target.bundleId === target.bundleId &&
      entry.target.windowId === target.windowId;
    if ([...this.denied.values()].some(matches))
      throw new ComputerUseError(403, "用户已拒绝此应用请求", "app_denied");
    for (const [id, entry] of this.once)
      if (matches(entry)) {
        this.once.delete(id);
        return;
      }
    if (![...this.pending.values()].some(matches)) {
      if (this.pending.size + this.once.size + this.denied.size >= 32)
        throw new ComputerUseError(409, "请先处理已有的应用许可请求", "app_approval_busy");
      const id = randomUUID();
      this.pending.set(id, {
        id,
        key,
        application: target.application,
        taskId,
        target,
        mode,
        expires: Date.now() + 300000
      });
    }
    throw new ComputerUseError(
      403,
      "请在执行主机的窗口访问设置中确认此应用，然后重新选择窗口",
      "app_approval_required"
    );
  }
}
