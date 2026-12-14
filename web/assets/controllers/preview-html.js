import { DOMPurify } from "../markdown/generated/dependencies.js";
import { ui } from "../ui/language.js";

// Only our empty document is parsed as srcdoc. The sandbox has no scripts,
// forms, popups or navigation privileges. Same-origin lets the reader restore
// scrolling and search text inside the isolated document.
const skeleton = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
<style>::highlight(reader-current){background:Highlight;color:HighlightText}html{overflow-wrap:anywhere}body{font:16px/1.55 system-ui,sans-serif;margin:24px}img,svg{max-width:100%}pre{white-space:pre-wrap}*{animation:none!important;transition:none!important}</style>
</head><body></body></html>`;

export function staticPage() {
  return `<iframe class="reader-html" title="${ui("静态预览")}" sandbox="allow-same-origin" referrerpolicy="no-referrer"></iframe>`;
}

export function mountStaticPage(frame, source, onReady, onShortcut) {
  frame.addEventListener("load", () => {
    const doc = frame.contentDocument;
    if (!frame.isConnected || !doc?.querySelector('meta[http-equiv="Content-Security-Policy"]')) return;
    const prepared = DOMPurify.sanitize(source, {
      WHOLE_DOCUMENT: true,
      USE_PROFILES: { html: true, svg: true, svgFilters: true },
      FORBID_TAGS: [
        "script",
        "base",
        "meta",
        "link",
        "iframe",
        "embed",
        "object",
        "audio",
        "video",
        "source",
        "form",
        "template",
        "foreignObject",
        "animate",
        "set",
        "animateTransform",
        "animateMotion"
      ],
      FORBID_ATTR: [
        "srcset",
        "action",
        "formaction",
        "target",
        "ping",
        "download",
        "autofocus",
        "contenteditable",
        "tabindex",
        "background",
        "poster",
        "name"
      ],
      ALLOW_DATA_ATTR: false,
      RETURN_DOM: true
    });
    for (const node of prepared.querySelectorAll("*")) {
      for (const attr of [...node.attributes]) {
        if (attr.localName === "href" && !(node.localName === "use" && attr.value.startsWith("#")))
          node.removeAttributeNode(attr);
      }
      if (
        node.hasAttribute("src") &&
        !(node.localName === "img" && /^data:image\//i.test(node.getAttribute("src")))
      )
        node.removeAttribute("src");
      if (node.matches("button,input,textarea,select")) node.disabled = true;
    }
    // Keep page-level styles without replacing our sandbox document or its policy.
    const body = prepared.querySelector("body");
    for (const [source, target] of [
      [prepared, doc.documentElement],
      [body, doc.body]
    ]) {
      for (const name of ["class", "id", "dir", "lang", "style"]) {
        if (source?.hasAttribute(name)) target.setAttribute(name, source.getAttribute(name));
      }
    }
    for (const style of prepared.querySelectorAll("head > style")) doc.head.append(style);
    if (body) {
      const contents = doc.createDocumentFragment();
      while (body.firstChild) contents.append(body.firstChild);
      doc.body.replaceChildren(contents);
    }
    doc.addEventListener("keydown", onShortcut);
    onReady();
  });
  frame.srcdoc = skeleton;
}
