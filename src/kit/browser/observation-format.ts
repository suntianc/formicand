import { z } from "zod";
import type { ToolResult } from "../visual-feedback.js";
import { regionRefSchema } from "./browser-observation.js";

const coverage = z.looseObject({
  scope: z.enum(["viewport", "document"]),
  matches: z.int().nonnegative(),
  renderedOnly: z.literal(true),
  virtualized: z.boolean(),
  crossOriginFrames: z.int().nonnegative(),
  closedShadowRoots: z.literal("excluded")
});
const pagination = {
  coverage,
  truncated: z.boolean(),
  truncationReasons: z.array(z.string()).optional(),
  nextCursor: z.uuid().optional()
};
const controlId = z.string().regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\/\d+$/iu);
const snapshotSchema = z
  .union([
    z.strictObject({
      ...pagination,
      cursorKind: z.enum(["ordinary", "detail"]).optional(),
      title: z.string(),
      text: z.string(),
      controls: z.array(z.looseObject({ role: z.string(), name: z.string(), id: controlId.optional() })),
      nativeInput: z.boolean().optional()
    }),
    z.strictObject({
      ...pagination,
      cursorKind: z.literal("list").optional(),
      regions: z.array(
        z.looseObject({
          role: z.string(),
          regionRef: regionRefSchema,
          label: z.string().optional(),
          context: z.string().optional()
        })
      )
    })
  ])
  .refine((data) => (!data.cursorKind || data.nextCursor) && (!data.nextCursor || data.truncated));

export type WorkingSnapshot = z.infer<typeof snapshotSchema>;
// The page's own field order is kept, which a parsed copy would not do.
const isSnapshot = (value: unknown): value is WorkingSnapshot => snapshotSchema.safeParse(value).success;

/** The parsed view a successful working-page observation carries, or nothing for any other result. */
export function workingSnapshot(details: Record<string, unknown>): WorkingSnapshot | undefined {
  if (details.ok !== true || details.pageKind !== "working" || typeof details.text !== "string") return;
  let value: unknown;
  try {
    value = JSON.parse(details.text);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  return isSnapshot(value) ? value : undefined;
}

// QuickJS reads details. Only the model-facing JSON loses the extra escaping.
// Nothing supplied by a web page can overwrite the receiver's result fields.
function display(
  input: { operation: string; target?: string; query?: { read?: string } },
  details: Record<string, unknown>
) {
  if (
    input.operation !== "observe" ||
    input.target ||
    input.query?.read === "value" ||
    "error" in details ||
    "errorCode" in details ||
    "image" in details ||
    "snapshot" in details ||
    "attachments" in details ||
    "download" in details
  )
    return details;
  const snapshot = workingSnapshot(details);
  if (!snapshot) return details;
  const { text: _text, ...outer } = details;
  return { ...outer, snapshot };
}

export function handoffText(
  input: Parameters<typeof display>[0],
  details: Record<string, unknown>
): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(display(input, details)) }],
    details,
    ...(details.ok === false ? { isError: true } : {})
  };
}
