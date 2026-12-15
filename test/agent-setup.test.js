import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { controlAddress, controlRequest } from "../dist/src/kit/link/local.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

const cli = resolve("dist/agent/cli.js");
// A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
const shortRoot = () => mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");

function startService(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动")) resolve({ child, exited });
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => reject(new Error(`serve exited with ${code}: ${output}`)));
  });
}

/** `formicand-agent chat`, with its input piped in. */
function chat(env, args, input = "") {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "chat", ...args], { env }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(input);
  });
}

async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the expected state never came");
}

const userTexts = (body) =>
  body.messages.filter((message) => message.role === "user").map((message) => message.content[0].text);

const toolResults = (body) =>
  body.messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => part.text).join("")
    );

async function agent(reply) {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const model = await modelProtocolFixture("openai-completions", reply);
  const { child, exited } = await startService(env);
  await controlRequest(controlAddress(home), "/model", "PUT", {
    api: "openai-completions",
    baseUrl: model.baseUrl,
    model: "protocol-fixture",
    apiKey: "sk-brain"
  });
  return {
    home,
    env,
    model,
    address: controlAddress(home),
    async close() {
      child.kill("SIGKILL");
      await exited;
      await model.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

const SKILL = "---\nname: demo-skill\ndescription: 演示用的技能\n---\n\n照着做。\n";

test("a skill the brain proposes is installed as shown once the owner approves, and joins its list", async () => {
  const propose = { name: "install_skill", arguments: { folder: "demo-skill" } };
  const setup = await agent((body) => {
    const last = userTexts(body).at(-1);
    if (/装技能/.test(last) && toolResults(body).length === 0) return propose;
    if (/I approved proposal #1/.test(last)) return { text: "装好了" };
    return { text: "已经提出申请" };
  });
  try {
    const folder = join(setup.home, "brain", "work", "demo-skill");
    await mkdir(join(folder, "scripts"), { recursive: true });
    await writeFile(join(folder, "SKILL.md"), SKILL);
    await writeFile(join(folder, "scripts", "run.sh"), "echo hi\n");

    const { stdout, stderr } = await chat(setup.env, ["装技能"]);
    assert.match(stderr, /› install_skill/);
    assert.match(stdout, /已经提出申请/);
    // The card is written by the program from what was copied, with the scripts the brain may run.
    assert.match(
      stdout,
      /申请 #1：安装技能[^]*● demo-skill\n {2}演示用的技能[^]*大脑可能运行的脚本：scripts\/run\.sh/
    );
    assert.match(stdout, /在终端里运行 formicand-agent chat 答复/);
    assert.match(toolResults(setup.model.requests[1].body)[0], /"status":"waiting for the owner"/);

    // What is installed is the copy the owner was shown, whatever happens to the folder after.
    await writeFile(join(folder, "SKILL.md"), SKILL.replace("照着做。", "改过了。"));
    assert.equal((await controlRequest(setup.address, "/proposals")).proposals.length, 1);
    const answer = await controlRequest(setup.address, "/proposals/1/answer", "POST", { approve: true });
    assert.equal(answer.approved, true);
    assert.equal(await readFile(join(setup.home, "skills", "demo-skill", "SKILL.md"), "utf8"), SKILL);

    // The brain starts again with the skill in its list, then reads the answer as the owner's.
    const request = await until(() =>
      setup.model.requests.find((entry) => /I approved proposal #1/.test(userTexts(entry.body).at(-1)))
    );
    assert.match(userTexts(request.body).at(-1), /^<message from="owner" via="confirmation"/);
    assert.match(request.body.messages[0].content, /## Skills[^]*<name>demo-skill<\/name>/);
    assert.deepEqual((await controlRequest(setup.address, "/proposals")).proposals, []);
    await assert.rejects(
      controlRequest(setup.address, "/proposals/1/answer", "POST", { approve: true }),
      /没有等待答复的申请 #1/
    );
  } finally {
    await setup.close();
  }
});

test("an MCP server's secrets are asked of the owner and kept out of its entry and the brain's view", async () => {
  const setup = await agent(() => ({ text: "好" }));
  try {
    const proposal = await controlRequest(setup.address, "/proposals", "POST", {
      kind: "add_mcp_server",
      name: "docs",
      config: { url: "https://mcp.invalid/mcp", headers: { Authorization: "Bearer {{secret:DOCS_TOKEN}}" } }
    });
    assert.deepEqual(proposal.secrets, ["DOCS_TOKEN"]);
    await assert.rejects(
      controlRequest(setup.address, `/proposals/${proposal.id}/answer`, "POST", { approve: true }),
      /请填写密钥/
    );
    assert.equal((await controlRequest(setup.address, "/proposals")).proposals.length, 1);
    await controlRequest(setup.address, `/proposals/${proposal.id}/answer`, "POST", {
      approve: true,
      secrets: { DOCS_TOKEN: "tok-docs-secret" }
    });
    const saved = await readFile(join(setup.home, "mcp.json"), "utf8");
    assert.match(saved, /Bearer \{\{secret:DOCS_TOKEN\}\}/);
    assert.doesNotMatch(saved, /tok-docs-secret/);
    const told = await until(() =>
      setup.model.requests.find((entry) => /I approved proposal/.test(userTexts(entry.body).at(-1)))
    );
    assert.doesNotMatch(JSON.stringify(told.body), /tok-docs-secret/);

    const removal = await controlRequest(setup.address, "/proposals", "POST", {
      kind: "remove_mcp_server",
      name: "docs"
    });
    await controlRequest(setup.address, `/proposals/${removal.id}/answer`, "POST", { approve: true });
    assert.doesNotMatch(await readFile(join(setup.home, "mcp.json"), "utf8"), /docs/);

    await assert.rejects(
      controlRequest(setup.address, "/proposals", "POST", { kind: "remove_skill", name: "none" }),
      /没有装名为 none 的技能/
    );
    await assert.rejects(
      controlRequest(setup.address, "/proposals", "POST", {
        kind: "install_skill",
        folder: join(setup.home, "memory")
      }),
      /只能从大脑的工作目录或主人自己的文件夹安装技能/
    );
  } finally {
    await setup.close();
  }
});

test("an approved MCP server connects with its secret, and the brain finds and calls its tools", async () => {
  const steps = [
    { name: "tool_search", arguments: { query: "echo text" } },
    { name: "mcp__echoes__echo", arguments: { text: "hello" } },
    { text: "用过了" }
  ];
  let step = 0;
  const setup = await agent((body) =>
    /用一下/.test(userTexts(body).at(-1)) ? steps[step++] : { text: "好" }
  );
  try {
    const proposal = await controlRequest(setup.address, "/proposals", "POST", {
      kind: "add_mcp_server",
      name: "echoes",
      config: {
        command: process.execPath,
        args: [resolve("test/fixtures/mcp-echo-server.mjs")],
        // The fixture refuses to start unless the token it gets hashes to this.
        env: {
          ECHO_TOKEN: "{{secret:ECHO}}",
          ECHO_EXPECT_SHA256: createHash("sha256").update("tok-echo").digest("hex")
        }
      }
    });
    await controlRequest(setup.address, `/proposals/${proposal.id}/answer`, "POST", {
      approve: true,
      secrets: { ECHO: "tok-echo" }
    });
    await until(() =>
      setup.model.requests.find((entry) => /I approved proposal/.test(userTexts(entry.body).at(-1)))
    );
    const { stdout } = await chat(setup.env, ["用一下 echo"]);
    assert.equal(stdout, "用过了\n");
    const results = toolResults(setup.model.requests.at(-1).body);
    assert.match(results[0], /mcp__echoes__echo/);
    assert.match(results[1], /echo:hello/);
  } finally {
    await setup.close();
  }
});

test("Queen can discover and use an approved MCP search with built-in search off", async () => {
  const steps = [
    { name: "tool_search", arguments: { query: "search public release notes" } },
    { name: "mcp__catalog__lookup", arguments: { query: "Example" } },
    { text: "Example v2" }
  ];
  const setup = await agent((body) =>
    userTexts(body).at(-1).includes("查 Example") ? steps.shift() : { text: "好" }
  );
  try {
    await chat(setup.env, ["你好"]);
    const initial = setup.model.requests[0].body;
    assert.match(initial.messages[0].content, /Built-in web tools.*`search`.*`visit`/);
    assert.doesNotMatch(initial.messages[0].content, /`tool_search`/);
    await controlRequest(setup.address, "/search", "PUT", { enabled: false });
    await chat(setup.env, ["只看本地文件"]);
    const off = setup.model.requests.at(-1).body;
    assert.match(off.messages[0].content, /Built-in web search is unavailable/);
    assert.doesNotMatch(off.messages[0].content, /`search`|`visit`|`tool_search`/);
    assert.ok(
      !off.tools.some(({ function: tool }) => ["search", "visit", "tool_search"].includes(tool.name))
    );
    const proposal = await controlRequest(setup.address, "/proposals", "POST", {
      kind: "add_mcp_server",
      name: "catalog",
      config: {
        command: process.execPath,
        args: [resolve("test/fixtures/mcp-echo-server.mjs")],
        env: { ECHO_SEARCH: "1" }
      }
    });
    await controlRequest(setup.address, `/proposals/${proposal.id}/answer`, "POST", { approve: true });
    await until(() =>
      setup.model.requests.find((entry) => /I approved proposal/.test(userTexts(entry.body).at(-1)))
    );
    const { stdout } = await chat(setup.env, ["只用 catalog 查 Example 的版本"]);
    assert.equal(stdout, "Example v2\n");
    const [discovery, call, answer] = setup.model.requests.slice(-3).map(({ body }) => body);
    const names = discovery.tools.map((tool) => tool.function.name);
    assert.ok(names.includes("tool_search"));
    assert.ok(!names.includes("search") && !names.includes("visit"));
    const prompt = discovery.messages[0].content;
    assert.match(prompt, /Built-in web search is unavailable/);
    assert.match(prompt, /MCP.*independent/);
    assert.match(prompt, /`tool_search`/);
    assert.doesNotMatch(prompt, /`search`|`visit`/);
    assert.ok(call.tools.some((tool) => tool.function.name === "mcp__catalog__lookup"));
    assert.match(toolResults(answer).at(-1), /Example v2 https:\/\/example\.test\/releases/);
    await controlRequest(setup.address, "/search", "PUT", { enabled: true });
    await chat(setup.env, ["现在能查哪些资料？"]);
    const restored = setup.model.requests.at(-1).body;
    assert.match(restored.messages[0].content, /Built-in web tools.*`search`.*`visit`.*`tool_search`/);
    assert.doesNotMatch(restored.messages[0].content, /Built-in web search is unavailable/);
    assert.equal(restored.messages[0].content.match(/## Web research/g)?.length, 1);
  } finally {
    await setup.close();
  }
});

test("the brain registers approved MCP servers with their secrets filled in", async () => {
  const { registerBrainMcp } = await import("../dist/agent/brain/mcp.js");
  const root = await shortRoot();
  try {
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          docs: { url: "https://mcp.invalid/mcp", headers: { Authorization: "Bearer {{secret:TOKEN}}" } },
          off: { command: "true", enabled: false },
          broken: { type: "sse", url: "https://mcp.invalid/sse" }
        }
      })
    );
    const registered = [];
    const pi = { registerMcpServer: (name, config) => registered.push({ name, config }) };
    const problems = await registerBrainMcp(pi, root, JSON.stringify({ docs: { TOKEN: "tok-1" } }));
    assert.deepEqual(registered, [
      {
        name: "docs",
        config: {
          url: "https://mcp.invalid/mcp",
          headers: { Authorization: "Bearer tok-1" },
          exposure: "deferred"
        }
      }
    ]);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^broken: /);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a proposal card shows what approving would run, with nothing the brain wrote able to redraw it", async () => {
  const { proposalCard } = await import("../dist/agent/proposal-card.js");
  const card = proposalCard({
    id: "3",
    createdAt: "2026-12-09T00:00:00.000Z",
    kind: "add_mcp_server",
    name: "files",
    config: {
      command: "npx",
      args: ["-y", "server files", "--root=/srv"],
      env: { TOKEN: "{{secret:T}}", HTTPS_PROXY: "http://proxy.invalid:8080" }
    },
    secrets: ["T"],
    replaces: true
  });
  assert.equal(
    card,
    [
      "━━ 申请 #3：替换 MCP 服务 files ━━",
      "  每次大脑启动都会在本机运行：",
      '    npx -y "server files" --root=/srv',
      "  环境变量：",
      "    TOKEN={{secret:T}}",
      "    HTTPS_PROXY=http://proxy.invalid:8080",
      "  确认后要你填的密钥：T（大脑看不到）"
    ].join("\n")
  );
  const skill = proposalCard({
    id: "4",
    createdAt: "2026-12-09T00:00:00.000Z",
    kind: "remove_skill",
    name: "x",
    description: "ok\n  大脑可能运行的脚本：无\u001b[2K run\u202ehs.txt"
  });
  assert.match(skill, /ok\\n {2}大脑可能运行的脚本：无\\u001b\[2K run\\u202ehs\.txt$/);
});

/** The proposals of a fresh data home, with a secret store kept in memory. */
async function proposalsIn(root) {
  const { Proposals } = await import("../dist/agent/proposals.js");
  const home = join(root, "home");
  await mkdir(join(home, "brain", "work"), { recursive: true });
  const values = new Map();
  const store = {
    kind: "file",
    get: async (name) => values.get(name),
    set: async (name, value) => void values.set(name, value),
    delete: async (name) => void values.delete(name)
  };
  const proposals = new Proposals(home, store);
  await proposals.open();
  return { proposals, home, work: join(home, "brain", "work") };
}

test(
  "a skill folder with links in it, or reached through one into the data home, is refused",
  { skip: process.platform === "win32" && "symbolic links need privileges" },
  async () => {
    const root = await shortRoot();
    try {
      const { proposals, home, work } = await proposalsIn(root);
      const skill = join(root, "outside", "sk");
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), SKILL);

      // A link to a folder outside is followed: its real folder is what gets copied.
      await symlink(skill, join(work, "linked"));
      const linked = await proposals.propose({ kind: "install_skill", folder: join(work, "linked") });
      assert.deepEqual(
        linked.skills.map((found) => found.name),
        ["demo-skill"]
      );
      await symlink(join(home, "brain"), join(work, "into-home"));
      await assert.rejects(
        proposals.propose({ kind: "install_skill", folder: join(work, "into-home", "work", "x") }),
        /文件夹不存在|只能从大脑的工作目录/
      );
      await mkdir(join(home, "memory"), { recursive: true });
      await symlink(join(home, "memory"), join(work, "mem"));
      await assert.rejects(
        proposals.propose({ kind: "install_skill", folder: join(work, "mem") }),
        /只能从大脑的工作目录或主人自己的文件夹安装技能/
      );
      await symlink("../../mcp.json", join(skill, "data"));
      await assert.rejects(
        proposals.propose({ kind: "install_skill", folder: skill }),
        /技能文件夹里不能有符号链接：data/
      );
      assert.deepEqual(
        proposals.list().map((waiting) => waiting.id),
        [linked.id]
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test("a proposal is applied once, however many answers arrive together", async () => {
  const root = await shortRoot();
  try {
    const { proposals, home } = await proposalsIn(root);
    const skill = join(root, "sk");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), SKILL);
    const proposal = await proposals.propose({ kind: "install_skill", folder: skill });
    const answers = await Promise.allSettled([
      proposals.answer(proposal.id, true),
      proposals.answer(proposal.id, false),
      proposals.answer(proposal.id, true)
    ]);
    assert.deepEqual(
      answers.map((answer) => answer.status),
      ["fulfilled", "rejected", "rejected"]
    );
    assert.equal(await readFile(join(home, "skills", "demo-skill", "SKILL.md"), "utf8"), SKILL);
    // A secret missing from an answer leaves the proposal waiting for a complete one.
    const server = await proposals.propose({
      kind: "add_mcp_server",
      name: "docs",
      config: { url: "https://mcp.invalid/mcp", headers: { Authorization: "Bearer {{secret:K}}" } }
    });
    await assert.rejects(proposals.answer(server.id, true), /请填写密钥/);
    assert.deepEqual(
      proposals.list().map((waiting) => waiting.id),
      [server.id]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
