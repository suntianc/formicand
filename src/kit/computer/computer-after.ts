import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { computerWaitCondition, type ComputerWaitCondition } from "./accessibility.js";
import { ComputerUseError } from "./computer-action.js";

export type AfterAction =
  | { kind: "dispatch" | "settled" | "field" }
  | { kind: "condition"; condition: ComputerWaitCondition; timeoutMs: number };

// The host owns both values. Keep deadlines on performance.now() until converting to wire milliseconds.
export const scriptInput = new AsyncLocalStorage<{ requestId: string; deadline: number }>();

const policy = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("condition"),
    condition: z.unknown(),
    timeoutMs: z.int().min(1).max(30_000).default(5000)
  }),
  z.strictObject({ kind: z.enum(["settled", "field", "dispatch"]) })
]);
const options = z.object({
  after: policy.optional(),
  observeAfter: z.boolean().optional(),
  requestId: z.uuid().optional(),
  budgetMs: z.int().min(1).max(60_000).optional()
});

export function actionOptions(body: Record<string, unknown>) {
  const parsed = options.safeParse(body);
  if (!parsed.success || (parsed.data.after && parsed.data.observeAfter !== undefined))
    throw new ComputerUseError(400, "动作后核验参数不合法，after 不能与 observeAfter 同传");
  const { after, budgetMs, requestId } = parsed.data;
  let check: AfterAction | undefined;
  if (after?.kind === "condition") {
    try {
      check = { ...after, condition: computerWaitCondition(after.condition) };
    } catch (error) {
      throw new ComputerUseError(400, error instanceof Error ? error.message : "等待条件不合法");
    }
  } else check = after;
  return { check, requestId, deadline: budgetMs === undefined ? undefined : performance.now() + budgetMs };
}

export type ActionOptions = ReturnType<typeof actionOptions>;

export function checkBudget(deadline?: number, after?: AfterAction) {
  const wait = after?.kind === "condition" ? Math.min(after.timeoutMs, 14500) : 0;
  if (deadline !== undefined && deadline - performance.now() < wait + 500)
    throw new ComputerUseError(409, "剩余预算不足，尚未发送本次输入", "budget_exhausted");
}

type Receipt = {
  requestId: string;
  sessionId: string;
  action: string;
  dispatchStatus: "sent" | "not_sent" | "unknown";
  pending: boolean;
};

// Recent delivery facts outlive a window, but never store field values or screenshots.
// Limit both the number of tasks and the number of entries per task.
export class InputReceipts {
  private readonly tasks = new Map<string, Map<string, Receipt>>();
  recent(taskId: string) {
    return Array.from(this.tasks.get(taskId)?.values() ?? [], (r) => ({ ...r }));
  }
  begin(taskId: string, sessionId: string, action: string, requestId: string) {
    let entries = this.tasks.get(taskId);
    if (!entries) entries = new Map();
    const existing = entries.get(requestId);
    if (existing)
      throw new ComputerUseError(
        409,
        "请求编号已使用，先查询派发记录",
        "duplicate_input",
        existing.dispatchStatus,
        true
      );
    this.tasks.delete(taskId);
    this.tasks.set(taskId, entries);
    if (this.tasks.size > 64) this.tasks.delete(this.tasks.keys().next().value!);
    if (entries.size >= 64) entries.delete(entries.keys().next().value!);
    const receipt: Receipt = { requestId, sessionId, action, dispatchStatus: "unknown", pending: true };
    entries.set(requestId, receipt);
    return receipt;
  }
}
