import type { WebPage } from "./search-provider.js";

/**
 * The main text of an HTML page, as Markdown. Defuddle keeps the article;
 * the repairs here cover what it leaves on Chinese and lazily loaded pages.
 *
 * Defuddle works through the whole page without a pause, a second or more
 * for each megabyte, so page-reader runs this in a worker thread of its own
 * (page-text-worker.ts) that a deadline can stop.
 */
export type PageText = Pick<WebPage, "title" | "content"> & {
  /** The page's markup, without its scripts, went past what is worked through. */
  cut?: boolean;
};

/**
 * Scripts, styles and comments carry no text a reader reads, and on some
 * pages (a WeChat article is four megabytes, nearly all script) they are
 * most of the markup. Article data in JSON-LD stays: it backs up the body.
 */
function withoutCode(html: string): string {
  return html
    .replace(/<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

/** `maxChars`: markup past this, once its scripts are gone, is left out and the text marked cut. */
export async function mainText(html: string, url: string, maxChars = Infinity): Promise<PageText> {
  const [{ parseHTML }, { Defuddle }] = await Promise.all([import("linkedom"), import("defuddle/node")]);
  const bare = withoutCode(html);
  const cut = bare.length > maxChars;
  const { document } = parseHTML(cut ? bare.slice(0, maxChars) : bare);
  // Lazily loaded images keep a placeholder in src and the picture under a name
  // such as data-src, data-original or #src.
  for (const image of Array.from(document.querySelectorAll("img"))) {
    const real = Array.from(image.attributes).find(
      (attribute) =>
        attribute.name !== "src" &&
        !/srcset/i.test(attribute.name) &&
        /src|original|lazy/i.test(attribute.name) &&
        /^(?:https?:)?\/\//i.test(attribute.value.trim())
    );
    if (real) image.setAttribute("src", real.value.trim());
  }
  const fallbackTitle = document.title.trim();
  // useAsync off: some site extractors would otherwise ask third-party services for the page.
  const result = await Defuddle(document, url, { markdown: true, useAsync: false });
  let content = withoutTrailingLinks(result.content.trim());
  const article = articleBody(result.schemaOrgData);
  if (article && visibleLength(content) < 500 && article.length > visibleLength(content)) content = article;
  const title = result.title.trim() || fallbackTitle;
  return { ...(title ? { title } : {}), content, ...(cut ? { cut } : {}) };
}

const LINK = /!?\[[^\]]*\]\([^)]*\)/g;

/** Related-article and footer link lists Defuddle keeps after the article; a block of only links goes. */
export function withoutTrailingLinks(markdown: string): string {
  const blocks = markdown.split(/\n{2,}/);
  const total = markdown.length;
  let dropped = 0;
  while (blocks.length > 1) {
    const last = blocks[blocks.length - 1];
    const links = last.match(LINK)?.length ?? 0;
    const rest = last.replace(LINK, "").replace(/[\s|·•,，、/*+>#\d.():：（）\-–—]+/g, "");
    if (links < 2 || rest.length > links * 2 || dropped + last.length > total / 2) break;
    dropped += last.length;
    blocks.pop();
  }
  return blocks.join("\n\n");
}

function articleBody(data: unknown): string | undefined {
  const stack = [data];
  while (stack.length) {
    const value = stack.pop();
    if (Array.isArray(value)) stack.push(...(value as unknown[]));
    else if (value && typeof value === "object") {
      const body = (value as { articleBody?: unknown }).articleBody;
      if (typeof body === "string" && body.trim()) return body.trim();
      stack.push(...Object.values(value));
    }
  }
  return undefined;
}

function visibleLength(markdown: string): number {
  return markdown.replace(LINK, "").replace(/\s+/g, "").length;
}

/**
 * How much of a page a reader would read: link targets, pictures and markup
 * left in the Markdown do not count. A sign-in wall, a "loading" shell or an
 * empty frame has next to none.
 */
export function readableLength(markdown: string): number {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, "").length;
}
