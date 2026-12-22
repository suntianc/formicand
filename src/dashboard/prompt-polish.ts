import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { SummaryCompletion } from "../kit/session/handoff-summary.js";
import type { ModelRoleRequest } from "../runtime/role-models.js";
import type { ProjectFileIndex } from "../workspace/project-file-index.js";
import { projectOverview } from "../workspace/project-overview.js";

export interface PolishOptions {
  harnessRoot: string;
  projectForId(projectId: string): Promise<{ projectName?: string; projectDirectory?: string } | null>;
  polishModel(request: ModelRoleRequest): Promise<SummaryCompletion>;
}

const plain = (text: string) => !text.includes("\0");
const field = (limit: number) => z.string().trim().min(1).max(limit).refine(plain);
export const polishRequestSchema = z.object({
  draft: z.string().refine((text) => plain(text) && Boolean(text.trim())),
  projectId: field(200).optional(),
  profileId: field(200).optional(),
  model: field(256).optional(),
  previousTurn: z
    .object({
      user: z.string().max(2048).refine(plain).optional(),
      assistant: z.string().max(4096).refine(plain).optional()
    })
    .optional(),
  attachments: z
    .array(field(255).refine((name) => !/[\\/\r\n]/.test(name)))
    .max(32)
    .default([]),
  files: z
    .array(field(1024).refine((name) => !/[\r\n]/.test(name)))
    .max(32)
    .default([])
});
type PolishRequest = z.infer<typeof polishRequestSchema>;

/** A transient text transformation. No session, tools, draft storage or uploaded file reads. */
export function createPromptPolisher(options: PolishOptions, index: ProjectFileIndex) {
  return async (input: PolishRequest, client: AbortSignal) => {
    const signal = AbortSignal.any([client, AbortSignal.timeout(45_000)]);
    signal.throwIfAborted();
    const project = input.projectId ? await options.projectForId(input.projectId) : null;
    const directory = project?.projectDirectory;
    const files = input.files.filter((path) => input.draft.includes("@" + path));
    const [systemPrompt, complete, overview] = await Promise.all([
      readFile(join(options.harnessRoot, ".pi", "prompts", "formicand-prompt-polish.md"), "utf8"),
      options.polishModel({ profileId: input.profileId, model: input.model, projectDirectory: directory }),
      directory ? projectOverview(index, directory, files) : undefined
    ]);
    signal.throwIfAborted();
    const context = {
      project: project ? { name: project.projectName, ...overview } : undefined,
      previousTurn: input.previousTurn,
      attachments: input.attachments.length ? input.attachments : undefined,
      files: files.length ? files : undefined
    };
    const text = JSON.stringify({ draft: input.draft, context });
    const reply = await complete(
      {
        systemPrompt: systemPrompt.trim(),
        messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }]
      },
      signal
    );
    signal.throwIfAborted();
    if (reply.stopReason !== "stop" || reply.content.some((part) => part.type === "toolCall"))
      throw new Error("Incomplete polish response");
    const result = reply.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("")
      .trim();
    if (!result || result.includes("\0") || /^<(think|analysis)>/i.test(result))
      throw new Error("Invalid polish response");
    return { text: result };
  };
}
