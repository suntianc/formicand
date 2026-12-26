import { isAbsolute } from "node:path";
import { executableName } from "../platform/local-program-command.js";
import { z } from "zod";
import { RequestInputError } from "../kit/request-input-error.js";
import {
  isLocalModelId,
  LOCAL_PROGRAMS,
  PROGRAM_COMMANDS,
  runPermissionSchema,
  type LocalProgram
} from "./selection.js";

const model = z.string().refine(isLocalModelId);
export const localEffort = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const settingsSchema = z.strictObject({
  enabled: z.boolean().optional(),
  hiddenModels: z.array(model).max(500).optional(),
  modelEfforts: z.record(model, localEffort).optional(),
  runPermission: runPermissionSchema.optional(),
  inheritUserConfig: z.boolean().optional(),
  executablePath: z
    .string()
    .max(4096)
    .refine((value) => isAbsolute(value) && !/[\0\r\n]/.test(value))
    .optional()
});
const claudeSettingsSchema = settingsSchema.extend({ formicandEntrypoint: z.boolean().optional() });
const programsSchema = z.strictObject({
  claude: claudeSettingsSchema.optional(),
  codex: settingsSchema.optional(),
  antigravity: settingsSchema.optional()
});
export type LocalProgramsConfig = z.infer<typeof programsSchema>;
export type LocalProgramSettings = z.infer<typeof claudeSettingsSchema>;
export type LocalEffort = z.infer<typeof localEffort>;

export function parseLocalPrograms(value: unknown): LocalProgramsConfig {
  const result = programsSchema.safeParse(value);
  if (!result.success) {
    const path = result.error.issues[0].path.join(".");
    throw new RequestInputError("本机程序设置不合法" + (path ? "（" + path + "）" : ""));
  }
  for (const program of LOCAL_PROGRAMS) {
    const path = result.data[program]?.executablePath;
    if (!path) continue;
    if (executableName(path) !== PROGRAM_COMMANDS[program])
      throw new RequestInputError("请选择 " + PROGRAM_COMMANDS[program] + " 的可执行文件");
  }
  return result.data;
}

/** Materialize defaults only for readers. Never write them back into a user's file. */
export function programSettings(
  config: LocalProgramsConfig | undefined,
  program: LocalProgram
): Required<Omit<LocalProgramSettings, "executablePath" | "formicandEntrypoint">> &
  Pick<LocalProgramSettings, "executablePath" | "formicandEntrypoint"> {
  return {
    enabled: true,
    hiddenModels: [],
    modelEfforts: {},
    runPermission: "auto",
    inheritUserConfig: true,
    ...(program === "claude" ? { formicandEntrypoint: false } : {}),
    ...config?.[program]
  };
}
