import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { createWebTools } from "../dist/src/kit/web/web-tools.js";
import { restBook } from "../dist/src/kit/web/service-rest.js";
import { ACCOUNT_REST_MS, nextUtcMidnight } from "../dist/src/kit/web/search-services.js";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/** One local server answering as each REST service, by path. */
async function services(t, handlers) {
  const saved = PROXY_KEYS.map((key) => [key, process.env[key]]);
  for (const key of PROXY_KEYS) delete process.env[key];
  const root = await mkdtemp(join(tmpdir(), "formicand-search-services-"));
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const [, service, ...rest] = req.url.split("/");
    const request = {
      service,
      path: `/${rest.join("/")}`,
      headers: req.headers,
      body: raw ? JSON.parse(raw) : {}
    };
    requests.push(request);
    const reply = await handlers[service]?.(request);
    if (reply === "hang") return;
    if (reply === "break") {
      // Headers and the start of a body, then the connection drops.
      res.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
      res.write('{"query":"q","results":[');
      setTimeout(() => res.destroy(), 20);
      return;
    }
    const { status = 200, body = {}, headers = {} } = reply ?? { status: 404 };
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  const port = await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    requests,
    restFile: join(root, "rests.json"),
    tools: (list, options = {}) =>
      createWebTools({
        services: list.map((entry) => {
          const service = typeof entry === "string" ? { id: entry } : entry;
          return { endpoint: `${base}/${service.id}`, ...service };
        }),
        restFile: join(root, "rests.json"),
        localRead: false,
        ...options
      })
  };
}

const tavilyResults = (results) => ({ body: { query: "q", results, response_time: 0.1 } });
const firecrawlResults = (web) => ({ body: { success: true, data: { web } } });
const anysearchResults = (results) => ({ body: { code: 0, message: "success", data: { results } } });

test("every service is asked at once, results interleave and a page found twice is listed once", async (t) => {
  const fixture = await services(t, {
    tavily: () =>
      tavilyResults([
        { url: "https://example.org/a", title: "A", content: "Tavily on A", published_date: "2026-10-01" },
        { url: "https://example.org/t2", title: "T2", content: "second" }
      ]),
    firecrawl: () =>
      firecrawlResults([
        {
          url: "https://www.example.org/a/?utm_source=x",
          title: "A again",
          description: "a longer Firecrawl excerpt on A"
        },
        { url: "https://example.org/f2", title: "F2", description: "f" }
      ]),
    anysearch: () => anysearchResults([{ url: "https://example.org/any", title: "Any", snippet: "s" }]),
    deepseek: ({ headers, body }) => {
      assert.equal(headers.authorization, "Bearer ds-secret");
      assert.equal(body.count, 4);
      return {
        body: {
          results: [
            {
              url: "https://example.org/ds",
              title: "DS",
              snippet: "short",
              summary: "model summary ds-secret"
            }
          ]
        }
      };
    }
  });
  const tools = fixture.tools(["tavily", "firecrawl", "anysearch", { id: "deepseek", apiKey: "ds-secret" }]);
  const result = await tools.get("search").execute({ query: "q", numResults: 4 });
  const { sources } = result.details;
  assert.deepEqual(
    sources.map((source) => source.url),
    ["https://example.org/a", "https://example.org/any", "https://example.org/ds", "https://example.org/t2"]
  );
  assert.deepEqual(sources[0].from, ["tavily", "firecrawl"]);
  assert.equal(sources[0].date, "2026-10-01");
  assert.equal(sources[0].snippet, "a longer Firecrawl excerpt on A", "the longer excerpt wins");
  assert.deepEqual(result.details.services, ["tavily", "firecrawl", "anysearch", "deepseek"]);
  assert.match(result.text, /from Tavily, Firecrawl, AnySearch, DeepSeek/);
  assert.match(result.text, /Found by: Tavily, Firecrawl/);
  assert.doesNotMatch(JSON.stringify(result), /ds-secret/);
  assert.match(result.text, /model summary \[REDACTED\]/);

  const tavily = fixture.requests.find((request) => request.service === "tavily");
  assert.equal(tavily.path, "/search");
  assert.equal(tavily.headers["x-tavily-access-mode"], "keyless");
  assert.equal(tavily.headers.authorization, undefined);
  assert.equal(tavily.body.max_results, 4);
  const firecrawl = fixture.requests.find((request) => request.service === "firecrawl");
  assert.equal(firecrawl.path, "/v2/search");
  assert.equal(firecrawl.headers.authorization, undefined);
  assert.equal(firecrawl.body.limit, 4);
  assert.equal(fixture.requests.find((request) => request.service === "anysearch").path, "/v1/search");
  assert.equal(fixture.requests.find((request) => request.service === "deepseek").path, "/v1/tools/search");
});

test("Keenable searches and reads pages with public access or a private key", async (t) => {
  const url = "https://example.org/paper";
  const source = { url, title: "论文", snippet: "摘要", published_at: "2026-10-01T00:00:00Z" };
  const fixture = await services(t, {
    keenable: ({ path }) =>
      path.startsWith("/v1/search")
        ? { body: { results: [source, { url: "file:///private" }] } }
        : {
            body: {
              status: "ok",
              results: [{ url, status: "ok", title: "论文", content: "正文".repeat(200), truncated: true }]
            }
          }
  });
  for (const apiKey of [undefined, "keen-test-key"]) {
    const tools = fixture.tools([{ id: "keenable", apiKey }], { maxContentChars: 400 });
    const result = await tools.get("search").execute({ query: "论文", numResults: 3 });
    assert.deepEqual(result.details.sources, [
      { url, title: "论文", snippet: "摘要", date: source.published_at, from: ["keenable"] }
    ]);
    const page = await tools.get("visit").execute({ url });
    assert.equal(page.details.reader, "keenable");
    assert.equal(page.details.truncated, true);
    assert.match(page.text, /Read by: Keenable\nNote: the page was cut short\.\n\n正文/);
    const [search, fetch] = fixture.requests.slice(-2);
    assert.equal(search.path, apiKey ? "/v1/search" : "/v1/search/public");
    assert.equal(search.body.query, "论文");
    assert.equal(search.body.max_results, 3);
    assert.equal(fetch.path, apiKey ? "/v1/fetch" : "/v1/fetch/public");
    assert.deepEqual(fetch.body.urls, [url]);
    assert.equal(fetch.body.content.max_chars, 400);
    for (const { headers, body } of [search, fetch]) {
      assert.equal(headers["x-keenable-title"], apiKey ? undefined : "Formicand");
      assert.equal(headers["x-api-key"], apiKey);
      assert.equal(headers.authorization, undefined);
      assert.doesNotMatch(JSON.stringify(body), /keen-test-key/);
    }
  }
});

test("Keenable distinguishes restricted sites and failed pages from a service rate limit", async (t) => {
  const denied = { code: "public_domain_requires_api_key", error: "API key required for this site" };
  const fixture = await services(t, {
    keenable: ({ body }) => {
      if (body.urls) return { body: { status: "failed", results: [{ status: "failed", error: denied }] } };
      if (body.query === "restricted") return { status: 429, body: denied };
      return { status: 429, body: { code: "public_rate_limit_hourly", retry_after_seconds: 120 } };
    }
  });
  const tools = fixture.tools(["keenable"]);
  await assert.rejects(tools.get("search").execute({ query: "restricted" }), /Keenable.*密钥/);
  await assert.rejects(tools.get("visit").execute({ url: "https://example.org/" }), /Keenable.*密钥/);
  assert.deepEqual(restBook(fixture.restFile).read(), {});
  const before = Date.now();
  await assert.rejects(tools.get("search").execute({ query: "other" }), /Keenable HTTP 429/);
  const rest = restBook(fixture.restFile).read().keenable;
  assert.equal(rest.reason, "rate");
  assert.ok(rest.until >= before + 120_000 && rest.until <= Date.now() + 120_000);
});

test("Keenable keeps a long public limit separate from an invalid account key", async (t) => {
  const fixture = await services(t, {
    keenable: ({ headers }) =>
      headers["x-api-key"]
        ? { status: 401, body: { error: "Invalid key keen-test-key" } }
        : {
            status: 429,
            headers: { "retry-after": "7200" },
            body: { code: "keyless_monthly_budget_exhausted", error: "Monthly budget exhausted" }
          }
  });
  const keyed = fixture.tools([{ id: "keenable", apiKey: "keen-test-key" }]);
  await assert.rejects(
    keyed.get("search").execute({ query: "q" }),
    (error) => /Keenable HTTP 401/.test(error.message) && !error.message.includes("keen-test-key")
  );
  assert.equal(fixture.requests.length, 1, "a rejected key never falls back to a public request");
  const before = Date.now();
  await assert.rejects(
    fixture.tools(["keenable"]).get("search").execute({ query: "q" }),
    /Keenable HTTP 429/
  );
  const rest = restBook(fixture.restFile).read().keenable;
  assert.equal(rest.reason, "rate");
  assert.ok(rest.until >= before + 7_200_000 && rest.until <= Date.now() + 7_200_000);
});

test("a key is sent as a bearer token and Tavily then leaves keyless mode", async (t) => {
  const fixture = await services(t, {
    tavily: () => tavilyResults([]),
    firecrawl: () => firecrawlResults([]),
    anysearch: () => anysearchResults([])
  });
  const tools = fixture.tools([
    { id: "tavily", apiKey: "tv-key" },
    { id: "firecrawl", apiKey: "fc-key" },
    { id: "anysearch", apiKey: "any-key" }
  ]);
  const result = await tools.get("search").execute({ query: "nothing" });
  assert.deepEqual(result.details.sources, []);
  assert.match(result.text, /No results\./);
  for (const [service, key] of [
    ["tavily", "tv-key"],
    ["firecrawl", "fc-key"],
    ["anysearch", "any-key"]
  ]) {
    const request = fixture.requests.find((entry) => entry.service === service);
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    assert.equal(request.headers["x-tavily-access-mode"], undefined);
  }
});

test("one failing service leaves the others' results; all failing is an error, never zero results", async (t) => {
  let tavilyUp = true;
  const fixture = await services(t, {
    tavily: () =>
      tavilyUp ? tavilyResults([{ url: "https://example.org/a", title: "A" }]) : { status: 503 },
    firecrawl: () => ({ status: 500, body: { error: "upstream broke" } }),
    anysearch: () => ({ body: { code: 1, message: "bad query" } })
  });
  const tools = fixture.tools(["tavily", "firecrawl", "anysearch"]);
  const result = await tools.get("search").execute({ query: "q" });
  assert.deepEqual(result.details.services, ["tavily"]);
  assert.deepEqual(
    result.details.failures.map((failure) => failure.service),
    ["firecrawl", "anysearch"]
  );
  assert.match(result.text, /Not included: Firecrawl HTTP 500：服务暂时不可用（upstream broke）/);
  assert.match(result.text, /Not included: AnySearch 没有成功：bad query/);
  tavilyUp = false;
  await assert.rejects(
    tools.get("search").execute({ query: "q" }),
    (error) => /搜索服务都没有成功/.test(error.message) && /Tavily HTTP 503/.test(error.message)
  );
});

test("a spent daily quota rests the service until midnight UTC, shared through the rest file", async (t) => {
  let anysearchCalls = 0;
  const fixture = await services(t, {
    tavily: () => ({
      status: 429,
      headers: { "retry-after": "30" },
      body: { error: { code: "ip_rate_limit_exceeded", message: "slow down", retry_after_seconds: 30 } }
    }),
    firecrawl: () => firecrawlResults([{ url: "https://example.org/f", title: "F" }]),
    anysearch: () => {
      anysearchCalls++;
      return { status: 402, body: { code: -1, message: "quota", error_code: "daily_free_quota_exhausted" } };
    }
  });
  const before = Date.now();
  const result = await fixture
    .tools(["tavily", "firecrawl", "anysearch"])
    .get("search")
    .execute({ query: "q" });
  assert.match(result.text, /AnySearch HTTP 402：今天的免费次数已用完/);
  const rests = restBook(fixture.restFile).read();
  assert.equal(rests.anysearch.reason, "quota");
  assert.equal(rests.anysearch.until, nextUtcMidnight());
  assert.equal(rests.tavily.reason, "rate");
  assert.ok(rests.tavily.until >= before + 30_000 && rests.tavily.until <= Date.now() + 30_000);
  const stored = JSON.parse(await readFile(fixture.restFile, "utf8"));
  assert.equal(stored.version, 1);

  // A new tool set, as another session would build, reads the same file and does not ask again.
  const again = await fixture
    .tools(["tavily", "firecrawl", "anysearch"])
    .get("search")
    .execute({ query: "q" });
  assert.equal(anysearchCalls, 1);
  assert.deepEqual(
    again.details.resting.map((rest) => rest.service),
    ["tavily", "anysearch"]
  );
  assert.match(again.text, /Not asked: AnySearch今天的免费次数已用完/);
  await assert.rejects(
    fixture.tools(["anysearch"]).get("search").execute({ query: "q" }),
    /开着的搜索服务都在休息：AnySearch今天的免费次数已用完/
  );
  restBook(fixture.restFile).clear(["anysearch"]);
  assert.equal(restBook(fixture.restFile).read().anysearch, undefined);
  // An expired rest is no rest, and a damaged file means nothing is resting.
  assert.deepEqual(restBook(fixture.restFile).read(Date.now() + 2 * 86_400_000), {});
  await writeFile(fixture.restFile, "{ half");
  assert.deepEqual(restBook(fixture.restFile).read(), {});
});

test("a stalled service times out alone and the others still answer", { timeout: 10_000 }, async (t) => {
  const fixture = await services(t, {
    tavily: () => "hang",
    firecrawl: () => firecrawlResults([{ url: "https://example.org/f", title: "F" }])
  });
  const result = await fixture
    .tools(["tavily", "firecrawl"], { timeoutMs: 400 })
    .get("search")
    .execute({ query: "q" })
    .catch((error) => error);
  // With one deadline for the whole call, a stalled service must not take the answered one down.
  assert.ok(!(result instanceof Error), String(result));
  assert.deepEqual(result.details.services, ["firecrawl"]);
  assert.match(result.text, /Tavily (?:超时|太慢)/);
});

test("services read a page this computer is not asked to read, Firecrawl first", async (t) => {
  // Enough text to count as a page someone would read.
  const filler = " It goes on long enough to be the article itself.".repeat(6);
  const fixture = await services(t, {
    firecrawl: ({ path, body }) => {
      assert.equal(path, "/v2/scrape");
      assert.equal(body.onlyMainContent, true);
      if (body.url.endsWith("/broken")) return { status: 500, body: { error: "render failed" } };
      return body.url.endsWith("/missing")
        ? { body: { success: true, data: { markdown: "Not found", metadata: { statusCode: 404 } } } }
        : {
            body: {
              success: true,
              data: {
                markdown: `# Paper\n\nRendered body.${filler}`,
                metadata: { title: "Paper", statusCode: 200, url: body.url }
              }
            }
          };
    },
    tavily: ({ path, body }) => {
      assert.equal(path, "/extract");
      return {
        body: {
          results: [{ url: body.urls[0], raw_content: `Tavily extracted body.${filler}` }],
          failed_results: []
        }
      };
    },
    anysearch: ({ path, body }) => {
      assert.equal(path, "/v1/extract");
      return {
        body: { code: 0, data: { url: body.url, title: "Any", content: `AnySearch body.${filler}` } }
      };
    },
    deepseek: ({ path }) => {
      assert.equal(path, "/v1/tools/fetch");
      return { body: { title: "DS", content: `DeepSeek body.${filler}` } };
    }
  });
  const tools = fixture.tools(["tavily", "firecrawl", "anysearch", { id: "deepseek", apiKey: "k" }]);
  const page = await tools.get("visit").execute({ url: "https://example.org/paper" });
  assert.equal(page.details.reader, "firecrawl");
  assert.equal(page.details.title, "Paper");
  assert.match(page.text, /^Title: Paper\nURL: https:\/\/example.org\/paper\nRead by: Firecrawl\n\n# Paper/);
  // The site's own 404 is the answer: no other reader is paid to hear it again.
  await assert.rejects(tools.get("visit").execute({ url: "https://example.org/missing" }), /HTTP 404/);
  assert.equal(fixture.requests.filter((request) => request.service === "tavily").length, 0);
  // A reader that broke hands the page to the next one; only two are asked for one page.
  const second = await tools.get("visit").execute({ url: "https://example.org/broken" });
  assert.equal(second.details.reader, "tavily");
  assert.match(second.text, /Tavily extracted body/);
  assert.match(second.text, /Note: Firecrawl HTTP 500/);
  assert.equal(fixture.requests.filter((request) => request.service === "anysearch").length, 0);
  // Without Firecrawl and Tavily, AnySearch then DeepSeek read.
  const other = fixture.tools(["anysearch", { id: "deepseek", apiKey: "k" }]);
  assert.match((await other.get("visit").execute({ url: "https://example.org/x" })).text, /AnySearch body/);
});

test("visit refuses private addresses before any reader is asked", async (t) => {
  const fixture = await services(t, {});
  const tools = fixture.tools(["firecrawl"]);
  for (const url of [
    "http://127.0.0.1:8080/",
    "http://localhost/",
    "http://[::ffff:127.0.0.1]/",
    "http://10.1.2.3/",
    "http://192.168.1.1/",
    "file:///etc/passwd",
    "https://user:pass@example.org/"
  ])
    await assert.rejects(
      tools.get("visit").execute({ url }),
      /private-network|http and https|credentials/,
      url
    );
  assert.equal(fixture.requests.length, 0);
});

test("an account with its own key that runs out of credit rests an hour, and says so", async (t) => {
  let calls = 0;
  const fixture = await services(t, {
    firecrawl: () => {
      calls++;
      return { status: 402, body: { success: false, error: "Insufficient credits" } };
    },
    anysearch: () => anysearchResults([{ url: "https://example.org/a", title: "A" }])
  });
  const before = Date.now();
  const tools = () => fixture.tools([{ id: "firecrawl", apiKey: "fc-key" }, "anysearch"]).get("search");
  const result = await tools().execute({ query: "q" });
  assert.match(
    result.text,
    /Firecrawl HTTP 402：账户额度已用完（Insufficient credits）。检查账户额度，一小时后会再试。/
  );
  assert.doesNotMatch(result.text, /免费次数/);
  const rest = restBook(fixture.restFile).read().firecrawl;
  assert.equal(rest.reason, "quota");
  assert.ok(rest.until >= before + ACCOUNT_REST_MS && rest.until <= Date.now() + ACCOUNT_REST_MS);
  assert.match((await tools().execute({ query: "q" })).text, /Not asked: Firecrawl账户额度已用完。/);
  assert.equal(calls, 1);
});

test("a body that breaks off midway is that service's failure, in its own words", async (t) => {
  const fixture = await services(t, {
    tavily: () => "break",
    anysearch: () => anysearchResults([{ url: "https://example.org/a", title: "A" }])
  });
  const result = await fixture.tools(["tavily", "anysearch"]).get("search").execute({ query: "q" });
  assert.deepEqual(result.details.services, ["anysearch"]);
  assert.match(result.text, /Not included: Tavily 的响应中途断开；稍后重试。/);
});

test("a rest file that fails once is tried again, and no staging file is left", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-rest-book-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warn = t.mock.method(console, "warn", () => {});
  const file = join(root, "rests.json");
  // A folder where the file should be: neither reading nor replacing it works.
  await mkdir(file);
  const book = restBook(file);
  book.record("tavily", { reason: "rate", until: Date.now() + 60_000 });
  book.record("exa", { reason: "rate", until: Date.now() + 60_000 });
  assert.deepEqual(Object.keys(book.read()).sort(), ["exa", "tavily"]);
  assert.equal(warn.mock.callCount(), 1);
  // Cleared while the file fails: it stays cleared, whatever the file says later.
  book.clear(["exa"]);
  await rm(file, { recursive: true });
  // Meanwhile another process writes the file, with its own rests and the old one.
  const other = restBook(file);
  other.record("anysearch", { reason: "rate", until: Date.now() + 60_000 });
  other.record("exa", { reason: "rate", until: Date.now() + 60_000 });
  // Reads alone, before any write, keep what this book still owes the file.
  assert.deepEqual(Object.keys(book.read()).sort(), ["anysearch", "tavily"]);
  assert.deepEqual(Object.keys(book.read()).sort(), ["anysearch", "tavily"]);
  book.record("firecrawl", { reason: "quota", until: Date.now() + 60_000 });
  // Another process now sees what this one knew.
  assert.deepEqual(Object.keys(restBook(file).read()).sort(), ["anysearch", "firecrawl", "tavily"]);
  assert.deepEqual(await readdir(root), ["rests.json"]);
  // Written, the book follows the file again: a clear by another process holds.
  restBook(file).clear(["tavily"]);
  assert.deepEqual(Object.keys(book.read()).sort(), ["anysearch", "firecrawl"]);
});

test("a sign-in wall from one service sends the page on, and the fullest short page is the last resort", async (t) => {
  const article = "The article itself, at the length a person reads. ".repeat(8);
  const wall =
    "![](https://example.org/account/unhuman?need_login=true) ![logo](https://example.org/logo.png) 安全验证：请完成验证后继续访问";
  const fixture = await services(t, {
    firecrawl: ({ body }) =>
      body.url.endsWith("/denied")
        ? { status: 403, body: { error: "We do not support this site." } }
        : {
            body: {
              success: true,
              data: { markdown: wall, metadata: { title: "安全验证", statusCode: 200 } }
            }
          },
    tavily: ({ body }) =>
      body.urls[0].endsWith("/denied")
        ? { status: 500, body: { detail: "broken" } }
        : {
            body: {
              results: [
                { url: body.urls[0], raw_content: body.urls[0].endsWith("/wall") ? article : "载入中 ..." }
              ],
              failed_results: []
            }
          }
  });
  const tools = fixture.tools(["tavily", "firecrawl"]);
  const read = await tools.get("visit").execute({ url: "https://example.org/wall" });
  assert.equal(read.details.reader, "tavily");
  assert.match(read.text, /Note: Firecrawl 读到的正文很短，可能是验证页/);
  const thin = await tools.get("visit").execute({ url: "https://example.org/thin" });
  assert.equal(thin.details.reader, "firecrawl");
  assert.match(thin.text, /Note: Firecrawl 读到的正文很短/);
  assert.match(thin.text, /Note: Tavily 读到的正文很短/);
  // Read again within minutes, the same answer comes back without asking.
  const asked = fixture.requests.length;
  await tools.get("visit").execute({ url: "https://example.org/thin" });
  assert.equal(fixture.requests.length, asked);
  // Several reasons read as one sentence.
  const denied = await tools
    .get("visit")
    .execute({ url: "https://example.org/denied" })
    .catch((error) => error);
  assert.match(denied.message, /^没有读到这个网页：Firecrawl HTTP 403.*；Tavily HTTP 500.*。$/);
  assert.doesNotMatch(denied.message, /。；/);
});

test("twenty results with long excerpts stay small enough to stay in the conversation", async (t) => {
  const fixture = await services(t, {
    tavily: () =>
      tavilyResults(
        Array.from({ length: 20 }, (_, index) => ({
          url: `https://example.org/${index}/${"path".repeat(20)}`,
          title: `Result ${index} ${"with a long title ".repeat(6)}`,
          content: `Excerpt ${index} ${"and a long excerpt that goes on ".repeat(100)}`
        }))
      )
  });
  const result = await fixture.tools(["tavily"]).get("search").execute({ query: "long", numResults: 20 });
  assert.equal(result.details.sources.length, 20);
  assert.ok(result.text.length < 20_000, `${result.text.length} characters`);
  assert.match(result.text, /Excerpt 19 and a long excerpt/);
});
