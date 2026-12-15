import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createServer } from "node:http";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { createWebTools } from "../dist/src/kit/web/web-tools.js";
import { charsetOf, readableAddress, readPageLocally } from "../dist/src/kit/web/page-reader.js";
import { withoutTrailingLinks } from "../dist/src/kit/web/page-text.js";
import { isPrivateHost } from "../dist/src/kit/web/public-url.js";
import { proxyFor } from "../dist/src/kit/model/http-transport.js";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
const ARTICLE = `<p>${"Formicand reads the main text of this article on this computer. ".repeat(12)}</p>`;

/** A local site and a local Firecrawl; pages are read from the site as if it were public. */
async function site(t, pages) {
  const saved = PROXY_KEYS.map((key) => [key, process.env[key]]);
  for (const key of PROXY_KEYS) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const hits = [];
  const scrapes = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url === "/firecrawl/v2/scrape") {
      const { url } = JSON.parse(raw);
      scrapes.push(url);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          success: true,
          data: {
            markdown: "# Rendered\n\nRendered by the service.",
            metadata: { title: "Rendered", statusCode: 200 }
          }
        })
      );
    }
    hits.push({ url: req.url, headers: req.headers });
    const page = pages[req.url];
    if (!page) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end("<h1>Not found</h1>");
    }
    const reply = page(req);
    if (reply === "hang") return;
    const { status = 200, type = "text/html; charset=utf-8", body = "", headers = {} } = reply;
    res.writeHead(status, { "content-type": type, ...headers });
    res.end(body);
  });
  const port = await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    hits,
    scrapes,
    tools: (options = {}) =>
      createWebTools({
        services: [{ id: "firecrawl", endpoint: `${base}/firecrawl` }],
        allowPrivateAddresses: true,
        ...options
      })
  };
}

test("an article is read on this computer as Markdown, with a browser's headers", async (t) => {
  const fixture = await site(t, {
    "/article": () => ({
      body: `<!doctype html><html><head><title>Local article</title></head><body>
        <nav><a href="/">Home</a> <a href="/about">About</a></nav>
        <article><h1>Local article</h1>${ARTICLE}
          <img src="/loading.gif" data-src="https://cdn.example.org/real.jpg" alt="figure">
        </article>
        <footer>Copyright footer</footer></body></html>`
    })
  });
  const page = await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/article` });
  assert.equal(page.details.reader, "local");
  assert.equal(page.details.title, "Local article");
  assert.equal(page.details.status, 200);
  assert.match(
    page.text,
    /^Title: Local article\nURL: http:\/\/127\.0\.0\.1:\d+\/article\nRead by: this computer\n\n/
  );
  assert.match(page.text, /Formicand reads the main text/);
  assert.match(
    page.text,
    /https:\/\/cdn\.example\.org\/real\.jpg/,
    "a lazily loaded image keeps its real address"
  );
  assert.doesNotMatch(page.text, /<article>|<p>/);
  const headers = fixture.hits[0].headers;
  assert.match(headers.accept, /^text\/markdown/);
  assert.match(headers["user-agent"], /Chrome\//);
  assert.match(headers["accept-language"], /zh-CN/);
  assert.equal(fixture.scrapes.length, 0, "no service is asked for a page read here");

  // Read again within minutes: answered from memory.
  await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/article` });
  const tools = fixture.tools();
  await tools.get("visit").execute({ url: `${fixture.base}/article` });
  await tools.get("visit").execute({ url: `${fixture.base}/article` });
  assert.equal(fixture.hits.length, 3);
});

test("a site that answers in Markdown is returned as it is, title from its front matter", async (t) => {
  const fixture = await site(t, {
    "/md": () => ({
      type: "text/markdown; charset=utf-8",
      body: `---\ntitle: "Markdown page"\n---\n\n# Heading\n\n${"Plain markdown body. ".repeat(20)}`
    })
  });
  const page = await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/md` });
  assert.equal(page.details.title, "Markdown page");
  assert.equal(page.details.contentType, "text/markdown");
  assert.match(page.text, /# Heading\n\nPlain markdown body/);
});

test("a GBK page declared in its meta tag is decoded, and redirects are followed", async (t) => {
  const gbk = Buffer.from("d6d0cec4d5fdcec4a3bacbb3c0fbb6c1c8a1b1beb5d8cdf8d2b3a1a3".repeat(20), "hex");
  const fixture = await site(t, {
    "/old": () => ({ status: 301, headers: { location: "/gbk" } }),
    "/gbk": () => ({
      type: "text/html",
      body: Buffer.concat([
        Buffer.from('<html><head><meta charset="gb2312"><title>GBK</title></head><body><article><p>'),
        gbk,
        Buffer.from("</p></article></body></html>")
      ])
    })
  });
  const page = await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/old` });
  assert.match(page.text, /中文正文：顺利读取本地网页。/);
  assert.equal(page.details.url, `${fixture.base}/gbk`);
});

test("the site's 404 is the answer; a short scripted page and a PDF go to a service", async (t) => {
  const fixture = await site(t, {
    "/app": () => ({
      body: '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
    }),
    "/paper.pdf": () => ({ type: "application/pdf", body: "%PDF-1.7" }),
    "/gone": () => ({ status: 410, body: "gone" }),
    "/blocked": () => ({ status: 403, body: "forbidden" })
  });
  const tools = fixture.tools();
  await assert.rejects(tools.get("visit").execute({ url: `${fixture.base}/missing` }), /HTTP 404/);
  await assert.rejects(tools.get("visit").execute({ url: `${fixture.base}/gone` }), /HTTP 410/);
  assert.equal(fixture.scrapes.length, 0, "a page the site says is gone costs no service request");
  for (const path of ["/app", "/paper.pdf", "/blocked"]) {
    const page = await tools.get("visit").execute({ url: `${fixture.base}${path}` });
    assert.equal(page.details.reader, "firecrawl", path);
    assert.match(page.text, /Rendered by the service/);
  }
  assert.equal(fixture.scrapes.length, 3);
  // With no service left to ask, the short page read here is still returned, with a note.
  const alone = createWebTools({
    services: [{ id: "firecrawl", endpoint: "http://127.0.0.1:9/firecrawl" }],
    allowPrivateAddresses: true
  });
  const short = await alone.get("visit").execute({ url: `${fixture.base}/app` });
  assert.equal(short.details.reader, "local");
  assert.match(short.text, /Note: 本机读到的正文很短/);
  assert.match(short.text, /Note: Firecrawl 网络连接失败/);
});

test("without the test switch, a private address is refused before anything is fetched", async (t) => {
  const fixture = await site(t, { "/article": () => ({ body: ARTICLE }) });
  await assert.rejects(
    fixture
      .tools({ allowPrivateAddresses: false })
      .get("visit")
      .execute({ url: `${fixture.base}/article` }),
    /private-network/
  );
  assert.equal(fixture.hits.length, 0);
});

/**
 * `name` looks public to a lookup made before connecting and resolves to this
 * computer when a socket connects, as a name re-pointed between the two would.
 * A connecting socket asks with `hints`; a check made ahead of it does not.
 */
function reboundName(t, name) {
  const original = dns.lookup;
  mock.method(dns, "lookup", (hostname, options, callback) => {
    if (hostname !== name) return original(hostname, options, callback);
    const connecting = "hints" in options;
    const address = { address: connecting ? "127.0.0.1" : "93.184.216.34", family: 4 };
    process.nextTick(() =>
      options.all ? callback(null, [address]) : callback(null, address.address, address.family)
    );
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("a direct connection checks the address it connects to, also when a proxy is set for other requests", async (t) => {
  const fixture = await site(t, { "/article": () => ({ body: ARTICLE }) });
  reboundName(t, "rebound.example");
  const port = new URL(fixture.base).port;
  const tools = fixture.tools({ allowPrivateAddresses: false });
  // Only https has a proxy, so this http request connects directly.
  process.env.HTTPS_PROXY = "http://127.0.0.1:9";
  await assert.rejects(
    tools.get("visit").execute({ url: `http://rebound.example:${port}/article` }),
    /private-network/
  );
  // A name the proxy settings leave out connects directly too.
  process.env.HTTP_PROXY = "http://127.0.0.1:9";
  process.env.NO_PROXY = "rebound.example";
  await assert.rejects(
    tools.get("visit").execute({ url: `http://rebound.example:${port}/other` }),
    /private-network/
  );
  assert.equal(fixture.hits.length, 0);
  assert.deepEqual(fixture.scrapes, [], "a refused address is not handed to a service");
});

test("each request takes the proxy undici would give it", () => {
  const at = (url, env) => proxyFor(new URL(url), env);
  const proxy = "http://127.0.0.1:7890";
  assert.equal(at("http://a.example/", { HTTPS_PROXY: proxy }), undefined);
  assert.equal(at("https://a.example/", { HTTPS_PROXY: proxy }), proxy);
  assert.equal(at("https://a.example/", { HTTP_PROXY: proxy }), proxy, "https falls back to the http proxy");
  assert.equal(at("https://localhost/", { HTTPS_PROXY: proxy }), undefined);
  const env = (noProxy) => ({ HTTPS_PROXY: proxy, NO_PROXY: noProxy });
  assert.equal(at("https://example.com/", env(".example.com")), undefined);
  assert.equal(at("https://a.example.com./", env("example.com")), undefined);
  assert.equal(at("https://example.com/", env("*.example.com")), proxy);
  assert.equal(at("https://a.example.com/", env("*.example.com")), undefined);
  assert.equal(at("https://example.com/", env("example.com:8443")), proxy);
  assert.equal(at("https://example.com:8443/", env("example.com:8443")), undefined);
  assert.equal(at("https://[2001:db8::1]/", env("2001:db8::1")), undefined);
  assert.equal(at("https://anything.example/", env("*")), undefined);
});

test("IPv4 carried inside IPv6 is judged by the IPv4 address", () => {
  for (const host of [
    "::7f00:1",
    "::127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "2002:c0a8:101::1",
    "fec0::1",
    "[fe80::1]"
  ])
    assert.equal(isPrivateHost(host), true, host);
  for (const host of [
    "::8.8.8.8",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "2002:808:808::1",
    "2606:4700::1111"
  ])
    assert.equal(isPrivateHost(host), false, host);
});

test("link lists after the article go, the article's own links stay", () => {
  const article = "Body with [one link](https://example.org/a) in a sentence that carries real text. "
    .repeat(4)
    .trim();
  const related =
    "- [Related one](https://example.org/1)\n- [Related two](https://example.org/2)\n- [Related three](https://example.org/3)";
  const footer = "[About](https://example.org/about) | [Contact](https://example.org/contact)";
  assert.equal(withoutTrailingLinks([article, related, footer].join("\n\n")), article);
  assert.equal(withoutTrailingLinks(related), related, "a page of only links is kept");
  assert.equal(withoutTrailingLinks(`${article}\n\nClosing words.`), `${article}\n\nClosing words.`);
});

test("charset: header first, then a byte order mark, then the meta tag", () => {
  const meta = Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk">');
  assert.equal(charsetOf("text/html; charset=big5", meta, true), "big5");
  assert.equal(charsetOf("text/html", meta, true), "gbk");
  assert.equal(charsetOf("text/html; charset=nonsense", meta, true), "gbk");
  assert.equal(charsetOf(null, Buffer.from([0xef, 0xbb, 0xbf, 0x41]), true), "utf-8");
  assert.equal(charsetOf("text/plain", meta, false), "utf-8");
});

test("GitHub file pages are read as raw text", () => {
  assert.equal(
    readableAddress("https://github.com/nodejs/node/blob/main/README.md#usage"),
    "https://raw.githubusercontent.com/nodejs/node/main/README.md"
  );
  assert.equal(readableAddress("https://github.com/nodejs/node"), "https://github.com/nodejs/node");
});

test("a slow page leaves half the visit for a service, and a short visit asks none in vain", async (t) => {
  const web = await site(t, { "/slow": () => "hang", "/slower": () => "hang" });
  const read = await web
    .tools({ timeoutMs: 6_000 })
    .get("visit")
    .execute({ url: `${web.base}/slow` });
  assert.equal(read.details.reader, "firecrawl");
  assert.equal(web.scrapes.length, 1);
  await assert.rejects(
    web
      .tools({ timeoutMs: 3_000 })
      .get("visit")
      .execute({ url: `${web.base}/slower` }),
    /没有读到这个网页：本机读取超时。/
  );
  assert.equal(web.scrapes.length, 1);
});

test("a huge page is cut at its limit, worked through apart from this process, and a deadline stops it", async (t) => {
  const paragraph = `<p>${"A long specification paragraph that keeps going for a while. ".repeat(20)}</p>\n`;
  const huge = `<html><head><title>Huge</title></head><body><article>${paragraph.repeat(
    Math.ceil(3_000_000 / paragraph.length)
  )}</article></body></html>`;
  // Definition lists of a specification: slow for the extractor, seconds for a megabyte.
  const entry =
    '<dl><dt><dfn id="d">term</dfn></dt><dd><p>See <a href="#t">this</a> and <code>that</code>.</p></dd></dl>\n';
  const dense = `<html><head><title>Dense</title></head><body><main>${entry.repeat(
    Math.ceil(1_200_000 / entry.length)
  )}</main></body></html>`;
  const web = await site(t, { "/huge": () => ({ body: huge }), "/dense": () => ({ body: dense }) });
  const page = await web
    .tools()
    .get("visit")
    .execute({ url: `${web.base}/huge` });
  assert.equal(page.details.reader, "local");
  assert.equal(page.details.truncated, true);
  assert.match(page.text, /Note: the page was cut short\./);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  t.after(() => clearInterval(timer));
  const started = Date.now();
  await assert.rejects(
    readPageLocally(`${web.base}/dense`, AbortSignal.timeout(600), {
      maxPageBytes: 8_000_000,
      allowPrivateAddresses: true
    }),
    (error) => /TimeoutError|AbortError/.test(error.name)
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `stopped after ${elapsed}ms`);
  // This process kept its pace meanwhile.
  assert.ok(ticks >= elapsed / 60, `${ticks} ticks in ${elapsed}ms`);
});

test("a page that is mostly script is read whole, its article after the script", async (t) => {
  const script = `<script>var state = ${JSON.stringify("x".repeat(3_000_000))};</script>`;
  const web = await site(t, {
    "/scripted": () => ({
      body: `<html><head><title>Scripted</title>${script}</head><body><article>${ARTICLE}</article></body></html>`
    })
  });
  const page = await web
    .tools()
    .get("visit")
    .execute({ url: `${web.base}/scripted` });
  assert.equal(page.details.reader, "local");
  assert.equal(page.details.truncated, false);
  assert.match(page.text, /Formicand reads the main text/);
});

test("a frameset page is read through its frames", async (t) => {
  const web = await site(t, {
    "/framed": () => ({
      body: '<html><head><title>阿部的主页</title></head><frameset cols="18%,82%"><frame src="menu.html" name="menu"><frame src="/main.html" name="main"></frameset></html>'
    }),
    "/menu.html": () => ({ body: "<html><body><p>プロフィール · 日記 · 写真</p></body></html>" }),
    "/main.html": () => ({ body: `<html><body><article>${ARTICLE}</article></body></html>` })
  });
  const page = await web
    .tools()
    .get("visit")
    .execute({ url: `${web.base}/framed` });
  assert.equal(page.details.reader, "local");
  assert.equal(page.details.title, "阿部的主页");
  assert.match(page.text, /プロフィール/);
  assert.match(page.text, /Formicand reads the main text/);
  assert.equal(web.scrapes.length, 0);
});

test("a long page comes in parts small enough to stay in the conversation, read on from the page kept", async (t) => {
  const paragraphs = Array.from(
    { length: 300 },
    (_, index) => `段落 ${String(index).padStart(3, "0")}：${"长网页里的一句话，要从头读到尾。".repeat(8)}🐜`
  );
  const web = await site(t, {
    "/long": () => ({
      body: `<html><head><title>Long</title></head><body><article>${paragraphs.map((text) => `<p>${text}</p>`).join("")}</article></body></html>`
    }),
    "/short": () => ({ body: `<html><body><article>${ARTICLE}</article></body></html>` })
  });
  const url = `${web.base}/long`;
  const { content: whole } = await readPageLocally(url, AbortSignal.timeout(10_000), {
    maxPageBytes: 8_000_000,
    allowPrivateAddresses: true
  });
  const visit = web.tools().get("visit");
  const parts = [];
  let start;
  for (;;) {
    const part = await visit.execute({ url, ...(start === undefined ? {} : { start }) });
    // Past 20,000 characters the session would archive the result out of the model's sight.
    assert.ok(part.text.length < 20_000, `${part.text.length} characters`);
    parts.push(part);
    const next = / with start (\d+) for the next part\./.exec(part.text)?.[1];
    if (!next) break;
    start = Number(next);
  }
  assert.ok(parts.length >= 3, `${parts.length} parts`);
  const text = (part) =>
    part.text.slice(part.text.indexOf("\n\n") + 2).replace(/\n\n\[Continues at start \d+\.\]$/, "");
  assert.equal(parts.map(text).join(""), whole);
  assert.match(
    parts[0].text,
    /^Part: characters 0–\d+ of \d+\. Visit this URL with start \d+ for the next part\.$/m
  );
  assert.match(parts.at(-1).text, /^Part: characters \d+–\d+ of \d+\. This is the last part\.$/m);
  assert.deepEqual(
    parts.map((part) => part.details.length),
    parts.map(() => whole.length)
  );
  // The page was read once; the later parts came from the page kept.
  assert.equal(web.hits.filter((hit) => hit.url === "/long").length, 2);
  await assert.rejects(visit.execute({ url, start: whole.length }), /正文只有 \d+ 字/);
  await assert.rejects(visit.execute({ url, start: -1 }), /start must be a whole number/);
  const short = await visit.execute({ url: `${web.base}/short` });
  assert.doesNotMatch(short.text, /Part:/);
  assert.equal(short.details.start, undefined);
});
