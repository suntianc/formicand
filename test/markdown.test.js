import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { renderMarkdown } from "../web/assets/markdown.js";
import { mountMarkdownAnchors, renderMarkdownDocument } from "../web/assets/controllers/preview-markdown.js";
import { artifactReferencePath, resolveArtifactLink } from "../web/assets/artifacts.js";
import { createConversationView } from "../web/assets/controllers/conversation-view.js";
import { mentionedFiles } from "../web/assets/controllers/session-files.js";
import { assistantDisplayContent, normalizeReasoningDisplay } from "../web/assets/activity.js";

const documentFor = (source, options) =>
  parseHTML(`<main>${renderMarkdown(source, options)}</main>`).document;

test("a file label that already names its line shows the locator only once", () => {
  const doc = documentFor(
    [
      "见 [src/duration.js:46](src/duration.js#L46) 和 [`duration.js#L21`](bin/duration.js:21)。",
      "[入口](src/index.js:12) 与 [版本:2](src/index.js:12)。",
      "[src/a.js:12:5](src/a.js:12:5) 和 [src/a.js#L12-L15](src/a.js#L12-L15)。"
    ].join("\n"),
    { resolveFile: () => true }
  );
  assert.deepEqual(
    [...doc.querySelectorAll("button.file-chip")].map((link) => [link.textContent, link.dataset.fileLine]),
    [
      ["src/duration.js:46", "46"],
      ["duration.js:21", "21"],
      ["入口:12", "12"],
      ["版本:2:12", "12"],
      ["src/a.js:12:5", "12"],
      ["src/a.js#L12-L15", "12"]
    ]
  );
});

test("Maestro keeps code locations in prose and preserves their labels, permissions and targets", () => {
  const doc = documentFor(
    [
      "在 [week.test.js:12](test/week.test.js#L12) 里，比较 `1w2d` 和 `1周2天`。",
      "另见 `test/zh.test.js:5`、[求和](test/sum.test.js:5) 和 `src/duration.js`。",
      "范围（[a.js#L12-L15](src/a.js#L12-L15)），参考 [报告](/out/report.md#L7)。",
      "",
      "[week.test.js](test/week.test.js#L12)"
    ].join("\n"),
    {
      codeReferences: true,
      resolveFile: (path) => path !== "src/a.js",
      resolveLocalLink: (path) =>
        path === "/out/report.md"
          ? { taskId: "task", artifactPath: "report.md", href: "/download" }
          : undefined
    }
  );
  assert.deepEqual(
    [...doc.querySelectorAll("p button.file-chip")].map((chip) => [
      chip.querySelector(".file-chip-name").textContent,
      chip.querySelector(".file-chip-line")?.textContent,
      chip.dataset.fileRef,
      chip.dataset.fileLine
    ]),
    [
      ["week.test.js", "L12", "test/week.test.js", "12"],
      ["test/zh.test.js", "L5", "test/zh.test.js", "5"],
      ["求和", "L5", "test/sum.test.js", "5"],
      ["src/duration.js", undefined, "src/duration.js", undefined]
    ]
  );
  assert.equal(doc.querySelector("p span.file-chip .file-chip-line").textContent, "L12-L15");
  assert.equal(doc.querySelector("p a.file-chip").dataset.messageArtifact, "report.md");
  assert.equal(doc.querySelector("p a.file-chip .file-chip-line").textContent, "L7");
  assert.equal(doc.querySelectorAll("p code").length, 2);
  assert.equal(doc.querySelector(".reference-list .file-chip-line").textContent, ":12");
});

test("described source locations keep their targets and inline Markdown separate from ordinary lists", () => {
  const source = [
    "- [src/duration.js:46](src/duration.js#L46)：`parseDuration` 函数。",
    "- `bin/duration.js:21`: CLI 的 **convert**，见 [入口](src/index.js:12)。",
    "- [报告](/out/report.md#L10)：<script>text</script>",
    "",
    "- 一般文字",
    "- [参数](src/args.js:5)：另见说明。",
    "",
    "1. [入口](src/a.js:1)：第一步",
    "2. [出口](src/b.js:2)：第二步"
  ].join("\n");
  const doc = documentFor(source, {
    codeReferences: true,
    resolveFile: (path) => path.startsWith("src/"),
    resolveLocalLink: (path) =>
      path === "/out/report.md" ? { taskId: "task", artifactPath: "report.md", href: "/download" } : undefined
  });
  const rows = doc.querySelectorAll(".code-references > li");
  assert.equal(rows.length, 3);
  const link = rows[0].querySelector("button");
  assert.equal(link.dataset.fileRef, "src/duration.js");
  assert.equal(link.dataset.fileLine, "46");
  assert.equal(link.querySelector(".file-chip-name").textContent, "src/duration.js");
  assert.equal(link.querySelector(".file-chip-line").textContent, "L46");
  assert.equal(rows[0].querySelector("code").textContent, "parseDuration");
  assert.equal(rows[1].querySelector("span.file-chip").textContent, "bin/duration.jsL21");
  assert.equal(rows[1].querySelector("strong").textContent, "convert");
  assert.equal(rows[1].querySelector("button").dataset.fileRef, "src/index.js");
  assert.equal(rows[2].querySelector("a").dataset.messageArtifact, "report.md");
  assert.equal(rows[2].querySelector("a").dataset.fileLine, "10");
  assert.equal(doc.querySelector("script"), null);
  assert.equal(doc.querySelectorAll("ul:not(.code-references) li").length, 2);
  assert.equal(doc.querySelectorAll("ol li").length, 2);
  assert.equal(documentFor(source).querySelector(".code-references"), null);
});

test("the next unfinished bullet keeps completed source locations aligned while streaming", () => {
  const first = "- [a.js:2](src/a.js:2)：入口。\n- [b.js:3](src/b.js:3)：出口。";
  for (const next of ["[c.js", "[c.js:5](src/c.js:5)", "普通列表项"]) {
    const doc = documentFor(`${first}\n- ${next}`, { codeReferences: true, streaming: true });
    assert.equal(doc.querySelectorAll(".code-references > li").length, 2);
    assert.equal(doc.querySelectorAll("li").length, 3);
  }
});

test("consecutive standalone references keep file permissions, labels and web hosts", () => {
  const doc = documentFor(
    "[交付报告](/index/report.md)\n\n[测试目录](./tests/fixtures/)\n[Node](https://nodejs.org/api)\n\n另见 [源码](web/app.js)。",
    {
      linkify: true,
      resolveLocalLink: (path) =>
        path === "/index/report.md"
          ? { artifactPath: "report.md", taskId: "task", size: 12 * 1024, href: "/download" }
          : undefined,
      resolveFile: (path) => path === "web/app.js"
    }
  );
  const list = doc.querySelector(".reference-list");
  assert.equal(list.querySelectorAll("li").length, 3);
  assert.equal(list.querySelector("a.file-chip").getAttribute("data-file-detail"), "12 KB");
  assert.equal(list.querySelector("span[data-file-kind=directory]").textContent, "测试目录");
  assert.equal(list.querySelector("a.link-chip .link-chip-host").textContent, "nodejs.org");
  assert.equal(list.querySelector("button"), null);
  assert.equal(doc.querySelector("p button.file-chip").dataset.fileRef, "web/app.js");
});

function artifactReply(source, paths) {
  const taskId = "example";
  const detail = {
    task: { taskId },
    storageRoot: "/workspace",
    artifacts: paths.map((relativePath) => ({ taskId, relativePath }))
  };
  return documentFor(source, {
    linkify: true,
    resolveLocalLink: (path) => resolveArtifactLink(detail, path),
    resolveArtifactPath: (path) => artifactReferencePath(detail, path),
    resolveFile: () => true
  });
}

test("standalone references keep one card per published file and line, preferring a named link", () => {
  const path = "/workspace/example/artifacts/export/tables.sql";
  const body = artifactReply(
    [
      "`tables.sql`",
      "",
      `\`${path}\``,
      `[建表脚本](<${path}>)`,
      "`export/tables.sql:7`",
      `${path}#L7`,
      `${path}:8`
    ].join("\n"),
    ["export/tables.sql"]
  );
  assert.deepEqual(
    [...body.querySelectorAll(".reference-list li")].map((item) => item.textContent),
    ["建表脚本", "tables.sql:7", "tables.sql:8"]
  );
  assert.equal(body.querySelector("a").dataset.messageArtifact, "export/tables.sql");
});

test("an invalid artifact entry does not hide valid files or turn a missing path into a link", () => {
  assert.equal(resolveArtifactLink(artifactDetail(), undefined), undefined);
  const body = artifactReply("`report.md`\n`/workspace/example/artifacts/report.md`", [42, "report.md"]);
  assert.equal(body.querySelectorAll(".file-chip").length, 1);
});

test("duplicate bullet references collapse locally without removing inline or later mentions", () => {
  const path = "/workspace/example/artifacts/report.md";
  const body = artifactReply(
    `- [项目报告](${path})\n- \`report.md\`\n\n比较 \`report.md\` 和 \`${path}\`。\n\n\`report.md\``,
    ["report.md"]
  );
  assert.equal(body.querySelector(".reference-list a").textContent, "项目报告");
  assert.equal(body.querySelectorAll("p .file-chip").length, 2);
  assert.equal(body.querySelectorAll(".file-chip").length, 4);
});

test("a single file bullet gets a card without promoting web links or mixed lists", () => {
  const body = artifactReply("- `report.md`\n\n[来源](https://example.org)\n\n- `report.md`\n- 阅读说明", [
    "report.md"
  ]);
  assert.equal(body.querySelectorAll(".reference-list li").length, 1);
  assert.equal(body.querySelector(".reference-list button").dataset.fileRef, "report.md");
  assert.equal(body.querySelector(".standalone-reference .link-chip-title").textContent, "来源");
  assert.ok(body.querySelector("ul:not(.reference-list) button.file-chip"));
});

test("same basenames from different directories, other tasks and ambiguous names stay separate", () => {
  const references = [
    "`tables.sql`",
    "`a/tables.sql`",
    "`/workspace/example/artifacts/a/tables.sql`",
    "`/workspace/example/artifacts/b/tables.sql`",
    "`/workspace/other/artifacts/a/tables.sql`",
    "`/project/a/tables.sql`",
    "[来源](https://example.org)",
    "[来源](https://example.org)"
  ];
  const body = artifactReply(references.join("\n"), ["a/tables.sql", "b/tables.sql"]);
  assert.equal(body.querySelectorAll(".file-chip").length, 5);
  assert.equal(body.querySelectorAll(".link-chip").length, 2);
});

test("a file link opens whatever punctuation its name carries", () => {
  const names = [
    "2026年度个人工作小结（含生产数据）.docx",
    "《小结》图表，一、二.pdf",
    "销售报表(1).xlsx",
    "销售 报表 (1) 副本.xlsx",
    "R&D 100%.md"
  ];
  const link = (name) => `[**下载**](artifacts/${name})`;
  const doc = documentFor(
    [
      ...names.map((name) => `- ${link(name)}`),
      `- **${link(names[0])}**`,
      `- 见 ${link(names[3])}（含说明）`,
      `- [下载](<artifacts/${names[3]}>)`,
      "- `artifacts/" + names[0] + "`"
    ].join("\n"),
    { linkify: true, resolveFile: () => true }
  );
  assert.deepEqual(
    [...doc.querySelectorAll("li button.file-chip")].map((node) => node.dataset.fileRef),
    [...names, names[0], names[3], names[3], names[0]].map((name) => `artifacts/${name}`)
  );
  assert.equal(doc.querySelector("main").textContent.includes("]("), false);
  assert.deepEqual(
    mentionedFiles(
      [{ role: "assistant", content: names.map(link).join("，") }],
      () => undefined,
      () => true
    ),
    names.map((name) => `artifacts/${name}`)
  );
});

test("a link target ends at its own parenthesis", () => {
  const wiki = "https://example.invalid/wiki/Topic_(version)";
  const doc = documentFor(`（[条目](${wiki})）和 [说明](src/doc.md) (见 a.md)，[注](见附件 说明)`, {
    linkify: true
  });
  assert.equal(doc.querySelector("a").getAttribute("href"), wiki);
  assert.equal(doc.querySelectorAll(".file-chip").length, 1);
  assert.match(doc.querySelector("p").textContent, /说明 \(见 a\.md\)，\[注\]\(见附件 说明\)$/);
});

test("parenthesized file mentions keep punctuation outside the link and preserve copied text", () => {
  const doc = documentFor(
    "查看（[入口](src/main.ts:12)）和 (`src/index.ts`)。另见（[说明](src/doc.md) 中的 `title`）。",
    { resolveFile: (path) => path === "src/main.ts" }
  );
  const paragraph = doc.querySelector("p");
  assert.equal(paragraph.textContent, "查看（入口:12）和 (index.ts)。另见（说明 中的 title）。");
  const link = paragraph.querySelector("button");
  assert.equal(link.textContent, "入口:12");
  assert.equal(link.dataset.fileRef, "src/main.ts");
  assert.equal(link.dataset.fileLine, "12");
  assert.equal(paragraph.querySelector("code").textContent, "title");
});

test("activity linkification preserves URLs and trims surrounding punctuation", () => {
  const urls = [
    "https://example.invalid/a_b?x=a_b&next=c_d",
    "https://example.invalid/wiki/Topic_(version)",
    "https://x.com/thsottiaux/status/2106131810921136451"
  ];
  const source = `**${urls[0]}**\n(${urls[1]}).\n原帖：${urls[2]}，这是历史回放。`;
  const document = documentFor(source, { linkify: true });
  assert.deepEqual(
    [...document.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    urls
  );
  // A bare address reads without its scheme until the page's title is known.
  assert.equal(
    document.querySelector("strong a .link-chip-title").textContent,
    "example.invalid/a_b?x=a_b&next=c_d"
  );
  for (const link of document.querySelectorAll("a")) {
    assert.equal(link.getAttribute("target"), "_blank");
    assert.equal(link.getAttribute("rel"), "noopener noreferrer");
  }
  assert.equal(documentFor(urls[0]).querySelector("a"), null);
});

test("activity linkification keeps code literal, explicit links single and raw HTML inert", () => {
  const url = "https://example.invalid/a_b";
  const document = documentFor(
    `[${url}](${url})\n\n\`${url}\`\n\n\`\`\`\n${url}\n\`\`\`\n\n<img src=x onerror=fail()> [unsafe](javascript:alert(1)) https://user:secret@example.invalid/private`,
    { linkify: true }
  );
  assert.equal(document.querySelectorAll("a").length, 1);
  assert.equal(document.querySelector("a .link-chip-title").textContent, url);
  assert.equal(document.querySelector("a .link-chip-host").textContent, "example.invalid");
  assert.equal(document.querySelector("code a"), null);
  assert.equal(document.querySelectorAll("code").length, 2);
  assert.equal(document.querySelector("img"), null);
  assert.equal(document.querySelector("script"), null);
});

test("goal activity linkification coexists with math and keeps dollar signs inside bare URLs literal", () => {
  const url = "https://example.invalid/$folder$/source_a?x=$value$";
  const document = documentFor(`公式 $x_1^2$，证据：${url}，以及 \\(a*b\\)。`, { linkify: true });
  assert.equal(document.querySelectorAll("a").length, 1);
  assert.equal(document.querySelector("a").getAttribute("href"), url);
  assert.equal(document.querySelector("a .link-chip-title").textContent, url.replace("https://", ""));
  assert.deepEqual(
    [...document.querySelectorAll("annotation")].map((node) => node.textContent),
    ["x_1^2", "a*b"]
  );
  assert.equal(document.querySelector("a .katex"), null);
});

test("linkification never inserts an external link inside a registered artifact link label", () => {
  const label = "https://example.invalid/source_a";
  const document = documentFor(`[${label}](/registered.txt)`, {
    linkify: true,
    resolveLocalLink: () => ({ href: "/api/artifact", artifactPath: "registered.txt", taskId: "fixture" })
  });
  assert.equal(document.querySelectorAll("a").length, 1);
  assert.equal(document.querySelector("a").textContent, label);
  assert.equal(document.querySelector("a").dataset.messageArtifact, "registered.txt");
});

test("HTTP link destinations never pass through emphasis formatting", () => {
  const path = "https://example.invalid/sample_project/res_scene/file__final**.glb?x=a_b&next=c_d";
  const document = documentFor(`[**下载**](${path})`);
  const link = document.querySelector("a");
  assert.equal(link.getAttribute("href"), path);
  assert.equal(link.querySelector(".link-chip-title").textContent, "下载");
  assert.equal(link.querySelector(".link-chip-host").textContent, "example.invalid");
  assert.equal(link.querySelector("strong").textContent, "下载");
  assert.equal(link.hasAttribute("onclick"), false);
});

test("unregistered absolute local links remain complete literal paths", () => {
  for (const source of [
    "[工程](/Users/fixture/sample_project/res_scene/scene.glb)",
    "[工程](</Users/fixture/sample_project/res_scene/光影 场景.glb>)"
  ]) {
    const document = documentFor(source);
    assert.equal(document.querySelector("main").textContent, source);
    assert.equal(document.querySelector("a"), null);
    assert.equal(document.querySelector("em"), null);
  }
});

test("inline code stays literal and link labels cannot introduce HTML elements", () => {
  const document = documentFor(
    '`[code](https://example.invalid/a_b_c)` [<img src=x onerror="fail()">](https://example.invalid/a_b_c)'
  );
  assert.equal(document.querySelector("code").textContent, "[code](https://example.invalid/a_b_c)");
  assert.equal(document.querySelectorAll("a").length, 1);
  assert.equal(document.querySelector("img"), null);
  assert.equal(document.querySelector("a .link-chip-title").textContent, '<img src=x onerror="fail()">');
});

test("Markdown file navigation only recognizes empty anchors and keeps code and other HTML literal", () => {
  const anchor = '<a id="s02"></a>';
  const unsafe = '<a id="s02" onclick="fail()"></a>';
  const content = '<a name="s03">visible</a>';
  const source = [
    "[**模块**](#s02)",
    anchor,
    "## 模块",
    unsafe,
    content,
    "`" + anchor + "`",
    "```html\n" + anchor + "\n[example](#s02)\n```",
    "[<img src=x onerror=fail()>](#s02)",
    '[跳转](<#s02" onclick="fail>)'
  ].join("\n\n");
  const doc = documentFor(source, { linkify: "sites", documentAnchors: true });
  assert.equal(doc.querySelector('a[href="#s02"] strong')?.textContent, "模块");
  assert.equal(doc.querySelector("h2").textContent, "模块");
  assert.equal(doc.querySelector("p code").textContent, anchor);
  assert.ok(doc.querySelector("pre").textContent.includes(anchor));
  assert.ok(doc.querySelector("main").textContent.includes(unsafe));
  assert.ok(doc.querySelector("main").textContent.includes(content));
  assert.equal(doc.querySelector("img, [onclick], [onerror], #s02, [name=s03]"), null);
  const chat = documentFor(source, { linkify: true });
  assert.equal(chat.querySelector("a"), null);
  assert.equal(chat.querySelectorAll("p")[1].textContent, anchor);
});

test("file links resolve once per heading even with a matching bookmark and a linked title", () => {
  const source = [
    "[一](#api) [二](#api-1) [无](#api-2) [别名](#Section:2) [越界](#outside)",
    '<a id="api"></a>',
    "## **API**",
    '## [API](https://example.org/docs) <a name="Section:2"></a>'
  ].join("\n\n");
  const { document } = parseHTML(`<main id="outside">${renderMarkdownDocument(source)}</main>`);
  const article = document.querySelector("article");
  mountMarkdownAnchors(article, document.querySelector("main"));
  assert.equal(article.querySelector("p").textContent, "一 二 无 别名 越界");
  assert.deepEqual(
    [...article.querySelectorAll("a")].map((link) => link.getAttribute("href")),
    ["#api", "#api-1", "#Section:2", "https://example.org/docs"]
  );
});

test("executable and protocol-relative destinations never become anchors", () => {
  for (const destination of [
    "javascript:alert(1)",
    "data:text/html,<svg/onload=alert(1)>",
    "file:///tmp/private_scene.blend",
    "//example.invalid/scene.glb",
    "/\\example.invalid/scene.glb"
  ]) {
    const document = documentFor(`[unsafe](${destination})`);
    assert.equal(document.querySelector("a"), null);
    assert.equal(document.querySelector("svg"), null);
  }
});

const artifactDetail = () => ({
  workspaceRoot: "/Users/fixture/sample_project",
  task: { taskId: "task_scene" },
  artifacts: [
    {
      artifactId: "artifact_scene",
      taskId: "task_scene",
      relativePath: "exports/res_scene/光影 场景_01 & #?.blend",
      sha256: "sha_scene"
    }
  ]
});

test("abbreviated Windows paths in a Markdown table resolve as file references and the fenced list stays literal", () => {
  const names =
    "notes.md readme.txt config.json data.csv settings.yaml index.html app.py deploy.sh query.sql chart.svg sample.png app.log pyproject.toml change.diff app.ini notes.xml flow.mmd sample.js".split(
      " "
    );
  const abbreviated = names.map((name) => `...\\sample-files\\${name}`);
  const literal = names.map((name) => `C:\\sample-files\\${name}`).join("\n");
  const source = [
    "| Type | Path |",
    "| --- | --- |",
    ...abbreviated.map((path, i) => `| ${i} | \`${path}\` |`),
    "",
    "```",
    literal,
    "```"
  ].join("\n");
  const doc = documentFor(source, { linkify: true, resolveFile: () => true });
  assert.deepEqual(
    [...doc.querySelectorAll("td button.file-chip")].map((node) => node.dataset.fileRef),
    names.map((name) => `.../sample-files/${name}`)
  );
  assert.deepEqual(
    [...doc.querySelectorAll("td .file-chip-name")].map((node) => node.textContent),
    abbreviated
  );
  assert.equal(doc.querySelector("pre code").textContent, literal);
  assert.equal(doc.querySelector("pre .file-chip"), null);
  for (const invalid of ["...\\..\\notes.md", "...\\C:\\notes.md", "...\\\\host\\notes.md", "console.log"]) {
    assert.equal(documentFor("`" + invalid + "`", { linkify: true }).querySelector(".file-chip"), null);
  }
});

test("Windows paths in replies keep their drive and open the registered file", () => {
  const detail = {
    storageRoot: "C:\\data\\workspace",
    task: { taskId: "session" },
    artifacts: [{ taskId: "session", relativePath: "sample-files/notes.md" }]
  };
  const options = {
    linkify: true,
    resolveFile: () => true,
    resolveLocalLink: (path) => resolveArtifactLink(detail, path)
  };
  const path = "C:\\data\\workspace\\session\\artifacts\\sample-files\\notes.md";
  const url = "file:///C:/data/workspace/session/artifacts/sample-files/notes.md";
  for (const source of [path, url, "[报告](" + path + ")", "[报告](" + url + ")", "`" + url + "`"]) {
    const link = documentFor(source, options).querySelector("a.file-chip");
    assert.equal(link?.dataset.messageArtifact, "sample-files/notes.md", source);
    assert.equal(
      new URL(link.getAttribute("href"), "http://fixture.invalid").pathname,
      "/api/tasks/session/artifact"
    );
  }
  const lineLink = documentFor("[报告](" + path + ":8)", options).querySelector("a.file-chip");
  assert.equal(lineLink?.dataset.messageArtifact, "sample-files/notes.md");
  assert.equal(lineLink.querySelector(".file-chip-line").textContent, ":8");
  assert.equal(documentFor("file://remote/C:/data/docs/notes.md", options).querySelector(".file-chip"), null);
  const project = documentFor("正文（E:\\项目\\sample-files\\flow.mmd:9），", options);
  assert.equal(project.querySelector("button.file-chip")?.dataset.fileRef, "E:/项目/sample-files/flow.mmd");
  assert.equal(project.querySelector(".file-chip-line")?.textContent, ":9");
  for (const invalid of [
    "D:\\data\\workspace\\session\\artifacts\\sample-files\\notes.md",
    "C:\\data\\workspace\\session\\artifacts\\..\\artifacts\\sample-files\\notes.md",
    "file://remote/C:/data/workspace/session/artifacts/sample-files/notes.md"
  ]) {
    assert.equal(documentFor("[文件](" + invalid + ")", options).querySelector("a"), null);
  }
});

test("registered local paths resolve to the existing Task artifact endpoint without changing filenames", () => {
  const detail = artifactDetail();
  const path = `${detail.workspaceRoot}/${detail.task.taskId}/artifacts/${detail.artifacts[0].relativePath}`;
  const document = documentFor(`[sample_project/res_scene](<${path}>)`, {
    resolveLocalLink: (value) => resolveArtifactLink(detail, value)
  });
  const link = document.querySelector("a");
  const url = new URL(link.getAttribute("href"), "http://fixture.invalid");
  assert.equal(url.pathname, "/api/tasks/task_scene/artifact");
  assert.equal(url.searchParams.get("path"), detail.artifacts[0].relativePath);
  assert.equal(url.searchParams.get("download"), "1");
  assert.equal(url.hash, "");
  assert.equal(link.dataset.messageArtifact, detail.artifacts[0].relativePath);
  assert.equal(link.dataset.messageTask, "task_scene");
  assert.equal(link.textContent, "sample_project/res_scene");
  assert.deepEqual(resolveArtifactLink(detail, encodeURI(path)), resolveArtifactLink(detail, path));
});

test("artifact links use the Task storage root when the project directory is separate", () => {
  const detail = artifactDetail();
  detail.storageRoot = "/fixture/app-data/workspace";
  detail.artifacts.push({ taskId: detail.task.taskId, relativePath: "Harness-Introduction.pptx" });
  for (const artifact of detail.artifacts) {
    const path = `${detail.storageRoot}/${detail.task.taskId}/artifacts/${artifact.relativePath}`;
    const destination = path.includes(" ") ? `<${path}>` : path;
    const document = documentFor(`[可编辑 PPTX](${destination})`, {
      resolveLocalLink: (value) => resolveArtifactLink(detail, value)
    });
    const link = document.querySelector("a");
    assert.ok(link, "an indexed artifact in Task storage must render as a link");
    assert.equal(link.dataset.messageArtifact, artifact.relativePath);
    assert.equal(link.dataset.messageTask, detail.task.taskId);
    assert.equal(link.textContent, "可编辑 PPTX");
  }
  assert.equal(
    resolveArtifactLink(
      detail,
      `${detail.workspaceRoot}/${detail.task.taskId}/artifacts/${detail.artifacts[0].relativePath}`
    ),
    undefined,
    "the project root cannot stand in for Task storage"
  );
  delete detail.workspaceRoot;
  const path = `${detail.storageRoot}/${detail.task.taskId}/artifacts/${detail.artifacts[0].relativePath}`;
  assert.equal(resolveArtifactLink(detail, path)?.artifactPath, detail.artifacts[0].relativePath);
});

test("registered artifact links allow surrounding destination whitespace", () => {
  const detail = artifactDetail();
  const path = "Harness-Introduction.pptx";
  detail.artifacts.push({ taskId: detail.task.taskId, relativePath: path });
  const absolute = `${detail.workspaceRoot}/${detail.task.taskId}/artifacts/${path}`;
  for (const destination of [` ${absolute}`, `\t${absolute} `, ` <${absolute}> `]) {
    const document = documentFor(`[打开 PPT](${destination})`, {
      resolveLocalLink: (value) => resolveArtifactLink(detail, value)
    });
    assert.equal(document.querySelector("a")?.dataset.messageArtifact, path);
  }
  // An unregistered file is named, never linked.
  const source = "[私有文件]( /unregistered/private.pptx )";
  const document = documentFor(source, {
    resolveLocalLink: (value) => resolveArtifactLink(detail, value)
  });
  assert.equal(document.querySelector("a"), null);
  assert.equal(document.querySelector("span.file-chip .file-chip-name").textContent, "私有文件");
});

test("separate Task storage still refuses other Tasks, traversal and unindexed files", () => {
  const detail = artifactDetail();
  detail.storageRoot = "/fixture/app-data/workspace";
  const root = `${detail.storageRoot}/${detail.task.taskId}/artifacts/`;
  for (const path of [
    `${detail.storageRoot}/another_task/artifacts/${detail.artifacts[0].relativePath}`,
    `${root}../${detail.artifacts[0].relativePath}`,
    `${root}%2e%2e/${detail.artifacts[0].relativePath}`,
    `${root}unregistered_scene.blend`
  ])
    assert.equal(resolveArtifactLink(detail, path), undefined);
});

test("artifact resolution refuses unrelated paths, owners and traversal rather than using a basename", () => {
  const detail = artifactDetail();
  const root = `${detail.workspaceRoot}/${detail.task.taskId}/artifacts/`;
  for (const path of [
    `/elsewhere/${detail.artifacts[0].relativePath}`,
    `${detail.workspaceRoot}/another_task/artifacts/${detail.artifacts[0].relativePath}`,
    `${root}../${detail.artifacts[0].relativePath}`,
    `${root}%2e%2e/${detail.artifacts[0].relativePath}`,
    `${root}%252e%252e/${detail.artifacts[0].relativePath}`,
    `${root}unregistered_scene.blend`
  ])
    assert.equal(resolveArtifactLink(detail, path), undefined);
  detail.artifacts[0].taskId = "another_task";
  assert.equal(resolveArtifactLink(detail, root + detail.artifacts[0].relativePath), undefined);
  detail.artifacts = [{ taskId: "task_scene", relativePath: "../private.txt" }];
  assert.equal(resolveArtifactLink(detail, root + "../private.txt"), undefined);
});

test("quoted HTTP destinations stay within one escaped href attribute", () => {
  const destination = 'https://example.invalid/scene_a_b?x=" onmouseover="globalThis.injected=1';
  const document = documentFor(`[safe](<${destination}>)`);
  const link = document.querySelector("a");
  assert.equal(link.getAttribute("href"), destination);
  assert.equal(link.hasAttribute("onmouseover"), false);
  assert.equal(link.hasAttribute("onclick"), false);
  assert.equal(document.querySelectorAll("a").length, 1);
});

test("literal percent filenames take priority over URL-decoded alternatives in either index order", () => {
  const detail = artifactDetail();
  const paths = ["exports/report A.blend", "exports/report%20A.blend"];
  for (const order of [paths, [...paths].reverse()]) {
    detail.artifacts = order.map((relativePath) => ({ taskId: "task_scene", relativePath }));
    for (const path of paths)
      assert.equal(
        resolveArtifactLink(detail, `${detail.workspaceRoot}/task_scene/artifacts/${path}`).artifactPath,
        path
      );
    assert.equal(
      resolveArtifactLink(detail, `${detail.workspaceRoot}/task_scene/artifacts/exports/report%2520A.blend`)
        .artifactPath,
      "exports/report%20A.blend"
    );
  }
});

test("a rendered artifact click rechecks the current Task and current index before opening", () => {
  const detail = artifactDetail();
  detail.task.status = "completed";
  detail.runtime = { active: false };
  const state = { selected: "task_scene", detail, localMessages: [], executionHistoryOpen: new Map() };
  const { document } = parseHTML('<main id="conversation"></main>');
  const opened = [];
  const view = createConversationView({
    state,
    $: (selector) => document.querySelector(selector),
    bindStarterPrompts() {},
    textContent: (content) =>
      typeof content === "string" ? content : content.map((part) => part.text || "").join(""),
    openArtifact: (path) => opened.push(path)
  });
  const path = detail.artifacts[0].relativePath;
  view.renderConversation(
    [
      { role: "user", content: "合成链接", timestamp: 1 },
      {
        role: "assistant",
        content: `[工程](<${detail.workspaceRoot}/task_scene/artifacts/${path}>)`,
        timestamp: 2,
        stopReason: "stop"
      }
    ],
    detail.task
  );
  const link = document.querySelector("[data-message-artifact]");
  link.click();
  assert.deepEqual(opened, [path]);
  state.selected = "other_task";
  link.click();
  assert.deepEqual(opened, [path]);
  state.selected = "task_scene";
  detail.artifacts = [];
  link.click();
  assert.deepEqual(opened, [path]);
});

test("provider thinking headings render as three distinct paragraphs without wrapper or empty emphasis", () => {
  const source =
    "<thinking>**Planning PPTX creation****Creating script to build deck****Writing script now**\n****\n</thinking>";
  const document = documentFor(normalizeReasoningDisplay(source));
  assert.deepEqual(
    [...document.querySelectorAll("p")].map((node) => node.textContent),
    ["Planning PPTX creation", "Creating script to build deck", "Writing script now"]
  );
  assert.equal(document.querySelectorAll("strong").length, 3);
  assert.doesNotMatch(document.querySelector("main").textContent, /<thinking>|\*{4}/);
});

test("assistant Markdown renders math stars alongside prose and literal code", () => {
  const source = "**Formula**: $a*b*c$ and \\(x**2\\). Use `**kwargs`. $$u**2*v$$";
  const { document } = parseHTML(`<main>${renderMarkdown(source, { preserveMath: true })}</main>`);
  assert.equal(document.querySelector("strong").textContent, "Formula");
  assert.equal(document.querySelectorAll("strong").length, 1);
  assert.equal(document.querySelector("em"), null);
  assert.deepEqual(
    [...document.querySelectorAll("annotation")].map((node) => node.textContent),
    ["a*b*c", "x**2", "u**2*v"]
  );
  assert.equal(document.querySelector("code").textContent, "**kwargs");
  const escaped = parseHTML(
    `<main>${renderMarkdown("$<img src=x onerror=fail()>*y$", { preserveMath: true })}</main>`
  ).document;
  assert.equal(escaped.querySelector("img"), null);
  assert.equal(escaped.querySelector("annotation").textContent, "<img src=x onerror=fail()>*y");
});

test("assistant display normalization leaves fenced HTML and star operators readable", () => {
  const source =
    "<thinking>Read the sample.\n\n```html\n<thinking>literal</thinking>\n****\n```\n\nUse `**kwargs`, `a**2**2` and $a*b*c$.</thinking>\n\n**File created**.";
  const display = assistantDisplayContent(source);
  const document = documentFor(display[0].thinking);
  assert.equal(document.querySelector("pre code").textContent, "<thinking>literal</thinking>\n****");
  assert.deepEqual(
    [...document.querySelectorAll("p code")].map((node) => node.textContent),
    ["**kwargs", "a**2**2"]
  );
  const answer = documentFor(display[1].text);
  assert.equal(answer.querySelector("strong").textContent, "File created");
  assert.equal(answer.querySelector("main").textContent.trim(), "File created.");
  assert.equal(document.querySelector("thinking"), null);
});

test("a remembered thought layout still depends on whether it is being written", () => {
  const source = "<think> is a tag";
  for (let round = 0; round < 2; round += 1) {
    assert.equal(normalizeReasoningDisplay(source, { streaming: true }), "is a tag");
    assert.equal(normalizeReasoningDisplay(source), "<think> is a tag");
  }
  // A long thought with code, math and fences lays out in one pass per text.
  const long = Array.from(
    { length: 2000 },
    (_, index) => `**第 ${index} 步**\n看看 \`a.js\` 和 $x$。\n\`\`\`\ncode ${index}\n\`\`\`\n`
  ).join("");
  const started = performance.now();
  const laid = normalizeReasoningDisplay(long);
  assert.ok(performance.now() - started < 2000);
  assert.match(laid, /第 1999 步/);
});
