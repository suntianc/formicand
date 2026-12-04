import { z } from "zod";

// "Enter", "Shift+Tab", "Meta+A": modifiers, then one named key, letter or digit.
const keys = z
  .string()
  .max(40)
  .regex(
    /^(?:(?:Control|Ctrl|Alt|Shift|Meta|Cmd)\+)*(?:Enter|Tab|Escape|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Space|F(?:[1-9]|1[0-2])|[A-Za-z0-9])$/
  )
  .describe('One key with optional modifiers, such as "Enter", "Shift+Tab" or "Meta+A"');

/** Keyboard, scroll and navigation commands the extension sends as trusted input in a working tab. */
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
    z.object({ operation: z.literal("back"), pageId }).strict()
  ] as const;
}
