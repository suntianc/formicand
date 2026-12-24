const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

export const icon = (name, size = 16) =>
  `<svg class="doc-icon" width="${size}" height="${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const arrow = `<span class="card-arrow">${icon("arrow-up-right", "1em")}</span>`;

function home(html, en) {
  return html.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/, (_match, contents) => {
    const items = contents.replace(
      /<li>\s*<a ([^>]+)>([\s\S]*?)<\/a>\s*<\/li>/g,
      (_item, attributes, title) => {
        const kind = /README(?:\.zh-CN)?\.(?:md|html)/.test(attributes)
          ? "laptop"
          : /development/.test(attributes)
            ? "square-terminal"
            : "file-text";
        const install = kind === "laptop";
        const meta = install ? "macOS 14+ · Linux · Node.js 22.19+" : "";
        return `<li${install ? "" : ' class="entry-settings"'}><a ${attributes} class="entry-card ${install ? "entry-install" : "entry-route"}"><span class="entry-symbol">${icon(kind)}</span><strong>${title}</strong>${meta ? `<span class="entry-meta">${meta}</span>` : ""}${arrow}</a></li>`;
      }
    );
    return `<ul class="start-options entry-grid" aria-label="${en ? "Get started" : "开始使用"}">${items}</ul>`;
  });
}

// Source Markdown stays readable on GitHub. Enhance only the maintained user entry pages.
export function decorateArticle(page, html) {
  const file = page.file.replace(/^docs\/en\//, "docs/");
  if (file === "docs/README.md") return home(html, page.english);
  return html;
}
