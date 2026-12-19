import { z } from "zod";
import { BrowserUseError } from "../kit/browser/browser-error.js";
import { desiredChecked, validClick } from "../kit/browser/browser-observation.js";

export { BrowserUseError };

const text = z.string().min(1).max(2048);
const timeout = z.number().int().min(1).max(30_000).optional();
// Mirror Playwright getByRole so the roles in ARIA observations can be
// used both as targets and as containers in a scoped locator.
const role = z.enum([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem"
]);
const nth = z.number().int().min(0).max(10000).optional();
const matchText = text.regex(/\S/, "Use nonblank locator text");
const match = { exact: z.boolean().optional(), nth };
const atoms = [
  z.object({ kind: z.literal("role"), role, name: matchText.optional(), ...match }).strict(),
  z.object({ kind: z.literal("label"), text: matchText, ...match }).strict(),
  z.object({ kind: z.literal("text"), text: matchText, ...match }).strict(),
  z.object({ kind: z.literal("testId"), text: matchText, nth }).strict()
] as const;
const atom = z.discriminatedUnion("kind", atoms);
const context = { scope: z.array(atom).max(4).optional(), frameId: text.optional() };
export const browserLocatorSchema = z.discriminatedUnion("kind", [
  atoms[0].extend(context),
  atoms[1].extend(context),
  atoms[2].extend(context),
  atoms[3].extend(context)
]);
export type BrowserLocatorAtom = z.infer<typeof atom>;
export type BrowserLocator = z.infer<typeof browserLocatorSchema>;
export const browserObservationSchema = z.enum(["aria", "screenshot", "both", "none"]);
export type BrowserObservationMode = z.infer<typeof browserObservationSchema>;
const point = z.object({ x: z.number().finite().min(0), y: z.number().finite().min(0) }).strict();

/** Model inputs expose semantic locators, never page scripts, arbitrary executables or profiles. */
export const browserActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("navigate"), url: text }).strict(),
  z
    .object({
      type: z.literal("click"),
      target: browserLocatorSchema,
      button: z.enum(["left", "right"]).optional(),
      double: z.boolean().optional(),
      desiredChecked,
      expectDownload: z.boolean().optional()
    })
    .strict()
    .refine(validClick, "Use desiredChecked with a single left click and no expected download."),
  z.object({ type: z.literal("fill"), target: browserLocatorSchema, value: z.string().max(16_384) }).strict(),
  z
    .object({
      type: z.literal("press"),
      target: browserLocatorSchema,
      key: z.enum([
        "Enter",
        "Tab",
        "Escape",
        "Backspace",
        "Delete",
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "Home",
        "End",
        "PageUp",
        "PageDown",
        "ControlOrMeta+A"
      ])
    })
    .strict(),
  z.object({ type: z.literal("select"), target: browserLocatorSchema, value: text }).strict(),
  z
    .object({ type: z.literal("click_at"), ...point.shape, button: z.enum(["left", "right"]).optional() })
    .strict(),
  z.object({ type: z.literal("drag"), from: point, to: point }).strict(),
  z
    .object({
      type: z.literal("scroll"),
      ...point.shape,
      deltaX: z.number().finite().min(-10000).max(10000),
      deltaY: z.number().finite().min(-10000).max(10000)
    })
    .strict()
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;
export const browserConditionSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("element"),
      target: browserLocatorSchema,
      state: z.enum(["visible", "hidden", "attached", "detached", "enabled"])
    })
    .strict(),
  z
    .object({
      type: z.literal("count"),
      target: browserLocatorSchema,
      value: z.number().int().min(0).optional()
    })
    .strict(),
  z
    .object({
      type: z.literal("field"),
      target: browserLocatorSchema,
      read: z.enum(["value", "checked"])
    })
    .strict(),
  z
    .object({
      type: z.literal("text"),
      target: z.union([
        browserLocatorSchema,
        z.object({ kind: z.literal("body"), frameId: text.optional() }).strict()
      ]),
      read: z.enum(["innerText", "allInnerTexts", "allTextContents"])
    })
    .strict(),
  z.object({ type: z.literal("url"), url: text }).strict()
]);
export type BrowserCondition = z.infer<typeof browserConditionSchema>;

const observationOptions = {
  timeoutMs: timeout,
  observation: browserObservationSchema.optional(),
  frameId: text.optional()
};
export const browserInputs = {
  browser_open: z
    .object({ url: text, timeoutMs: timeout, observation: browserObservationSchema.optional() })
    .strict(),
  browser_observe: z
    .strictObject({ pageId: text.optional(), list: z.literal(true).optional(), ...observationOptions })
    .refine(
      (input) => (input.list ? Object.keys(input).length === 1 : input.pageId !== undefined),
      "Pass {list:true} alone, or a pageId with observation options."
    ),
  browser_act: z
    .object({
      pageId: text,
      action: browserActionSchema,
      observationId: text.optional(),
      ...observationOptions
    })
    .strict(),
  browser_wait: z.object({ pageId: text, condition: browserConditionSchema, ...observationOptions }).strict(),
  browser_close: z.object({ pageId: text.optional() }).strict()
};
export type BrowserOperation = keyof typeof browserInputs;

export function browserUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BrowserUseError("invalid_argument", "Browser Use requires an absolute HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new BrowserUseError(
      "invalid_argument",
      "Only HTTP(S) URLs without embedded credentials are supported"
    );
  return url.href;
}
