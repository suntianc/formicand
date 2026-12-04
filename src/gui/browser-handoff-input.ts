import { z } from "zod";

const size = z.int().min(1).max(100_000);
export const handoffMedia = {
  image: z.base64().max(10_000_000).optional(),
  mimeType: z.literal("image/jpeg").optional(),
  width: size.optional(),
  height: size.optional(),
  shotId: z.uuid().optional(),
  download: z
    .object({ downloadId: z.int().min(0), path: z.string().min(1).max(8192), filename: z.string().max(1024) })
    .strict()
    .optional()
};
const shotId = z.uuid().describe("From the latest screenshot; good for one action within 30 seconds");
const pixel = z.int().min(0).max(100_000).describe("Screenshot pixel, the page's CSS pixel");
export const expectDownload = z
  .boolean()
  .optional()
  .describe("Wait for the file this click downloads and save it to the Task instead of the user's Downloads");

// "Enter", "Shift+Tab", "Meta+A": modifiers, then one named key, letter or digit.
const keys = z
  .string()
  .max(40)
  .regex(
    /^(?:(?:Control|Ctrl|Alt|Shift|Meta|Cmd)\+)*(?:Enter|Tab|Escape|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Space|F(?:[1-9]|1[0-2])|[A-Za-z0-9])$/
  )
  .describe('One key with optional modifiers, such as "Enter", "Shift+Tab" or "Meta+A"');

/** Commands shared by both platforms, with each receiver's own page and control identifiers. */
export function pageInput<E extends z.ZodType, P extends z.ZodType>(elementId: E, pageId: P) {
  const focus = elementId.optional().describe("Control to focus first; omit to use the focused element");
  return [
    z
      .object({
        operation: z.literal("press"),
        pageId,
        keys,
        repeat: z.int().min(1).max(20).optional(),
        elementId: focus
      })
      .strict(),
    z
      .object({
        operation: z.literal("type"),
        pageId,
        text: z.string().min(1).max(16384),
        elementId: focus
      })
      .strict(),
    z
      .object({
        operation: z.literal("scroll"),
        pageId,
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.int().min(1).max(20).optional().describe("Wheel steps of about 100 pixels; default 3"),
        elementId: elementId.optional().describe("Control to scroll inside; omit for the page")
      })
      .strict(),
    z
      .object({
        operation: z.literal("navigate"),
        pageId,
        url: z
          .url({ protocol: /^https?$/ })
          .max(8192)
          .refine((value) => {
            const u = new URL(value);
            return !u.username && !u.password;
          }, "Expected a web URL without embedded credentials")
      })
      .strict(),
    z.object({ operation: z.literal("back"), pageId }).strict(),
    z.object({ operation: z.literal("screenshot"), pageId }).strict(),
    z
      .object({
        operation: z.literal("click_at"),
        pageId,
        shotId,
        x: pixel,
        y: pixel,
        button: z.enum(["left", "right"]).optional(),
        double: z.boolean().optional(),
        expectDownload
      })
      .strict(),
    z
      .object({
        operation: z.literal("drag"),
        pageId,
        shotId,
        x: pixel,
        y: pixel,
        toX: pixel,
        toY: pixel
      })
      .strict(),
    z
      .object({
        operation: z.literal("upload"),
        pageId,
        elementId: elementId.describe("The file field or the button that opens the file chooser"),
        paths: z
          .array(z.string().min(1).max(4096))
          .min(1)
          .max(10)
          .describe("Files in the project or Task folder")
      })
      .strict(),
    z
      .object({
        operation: z.literal("dialog"),
        pageId,
        accept: z
          .boolean()
          .describe("OK or Cancel on the page's alert, confirm, prompt or leave-page dialog"),
        text: z.string().max(4096).optional().describe("Answer to a prompt dialog")
      })
      .strict()
  ] as const;
}
