import { z } from "zod";
import { RequestInputError } from "../kit/request-input-error.js";

/** A retry must not turn the rejected local choice into a different model. */
export class LocalSelectionError extends RequestInputError {}

export const LOCAL_PROGRAMS = ["claude", "codex", "antigravity"] as const;
export type LocalProgram = (typeof LOCAL_PROGRAMS)[number];
export const PROGRAM_LABELS: Record<LocalProgram, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity"
};
export const PROGRAM_COMMANDS: Record<LocalProgram, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy"
};
export const runPermissionSchema = z.enum(["auto", "full"], { error: "运行权限只能是 auto 或 full" });
export type RunPermission = z.infer<typeof runPermissionSchema>;

export function isLocalProgram(value: unknown): value is LocalProgram {
  return typeof value === "string" && Object.hasOwn(PROGRAM_LABELS, value);
}

// Claude also advertises long-context aliases such as sonnet[1m].
export function isLocalModelId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 160 &&
    /^[A-Za-z0-9][A-Za-z0-9._:@/-]*(?:\[\d+[km]\])?$/i.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith("/") &&
    !value.startsWith("local:")
  );
}

export interface LocalSelection {
  program: LocalProgram;
  model: string;
}

export function localProfileId(program: LocalProgram, model: string): string {
  if (!isLocalProgram(program)) throw new LocalSelectionError("未知的本机程序");
  if (!isLocalModelId(model)) throw new LocalSelectionError("本机程序的模型编号不合法");
  return "local:" + program + "#" + model;
}

/** Only API profiles return undefined. Never let a broken local selection fall through to an API. */
export function parseLocalSelection(value: string | undefined): LocalSelection | undefined {
  if (!value?.startsWith("local:")) return undefined;
  const separator = value.indexOf("#");
  if (separator < 0) throw new LocalSelectionError("本机模型选择应为 local:程序#模型编号");
  const program = value.slice(6, separator);
  const model = value.slice(separator + 1);
  if (!isLocalProgram(program)) throw new LocalSelectionError("未知的本机程序");
  if (!isLocalModelId(model)) throw new LocalSelectionError("本机程序的模型编号不合法");
  return { program, model };
}

/** Both the immediate dispatch and a queued item's start check the profile and model together. */
export function delegatedLocalSelection(profileId: string | undefined, model: string | undefined) {
  const local = parseLocalSelection(profileId);
  if (isLocalModelReference(model) || (local && model && model !== local.model))
    throw new LocalSelectionError("本机模型编号与选择不一致，请通过 profileId 指定程序和模型");
  return local;
}

export function assertApiSelection(value: unknown, label = "主对话"): void {
  if (typeof value === "string" && value.trim().startsWith("local:"))
    throw new LocalSelectionError(label + "只能用 API 供应商的模型");
}

/** A bare API model such as local:latest predates local profiles. Only an encoded choice includes '#'. */
export function isLocalModelReference(value: unknown): boolean {
  return typeof value === "string" && value.trim().startsWith("local:") && value.includes("#");
}

export function assertApiModel(value: unknown, label = "主对话"): void {
  if (isLocalModelReference(value)) throw new LocalSelectionError(label + "只能用 API 供应商的模型");
}
