import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { serviceManager } from "../dist/agent/commands/manager.js";
import { controlAddress, controlRequest } from "../dist/src/kit/link/local.js";
import { startQueen, waitFor } from "./fixtures/queen.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

const cli = resolve("dist/agent/cli.js");

/** A data home of its own, and the `queen` command run in it. */
async function queenHome(t, more = {}) {
  // A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
  const root = await mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_LINK_PORT: "0",
    ...more
  };
  return {
    root,
    home,
    env,
    /** Runs one command to its end, with its input piped in. */
    queen: (args, input = "") =>
      new Promise((done) => {
        const child = execFile(process.execPath, [cli, ...args], { env }, (error, stdout, stderr) =>
          done({ code: error ? error.code : 0, stdout, stderr })
        );
        child.stdin.on("error", () => {});
        child.stdin.end(input);
      })
  };
}

/** A command that takes its piped input for a terminal: waits for each question, then answers it. */
function terminal(t, env, args) {
  const child = spawn(
    process.execPath,
    ["--import", "data:text/javascript,process.stdin.isTTY=true", cli, ...args],
    { env, stdio: ["pipe", "pipe", "pipe"] }
  );
  t.after(() => child.kill());
  const exited = new Promise((done) => child.once("exit", done));
  let shown = "";
  let read = 0;
  const show = (chunk) => (shown += chunk);
  child.stdout.setEncoding("utf8").on("data", show);
  child.stderr.setEncoding("utf8").on("data", show);
  const plain = () => shown.replace(/\u001b\[[\d;?]*[A-Za-z]/g, "");
  /** Waits for this to show after what was last waited for. */
  const sees = async (text) => {
    await waitFor(() => plain().indexOf(text, read) >= 0, `${text}\n${plain()}`);
    read = plain().indexOf(text, read) + text.length;
  };
  return {
    shown: plain,
    exited,
    sees,
    async answer(question, text) {
      await sees(question);
      child.stdin.write(`${text}\r`);
    }
  };
}

const json = async (path) => JSON.parse(await readFile(path, "utf8"));

test("settings are written while Queen is not running, and a key is never shown", async (t) => {
  const { home, queen } = await queenHome(t);
  const empty = await queen(["model", "show"]);
  assert.equal(empty.code, 0, empty.stderr);
  assert.match(empty.stdout, /还没有设置，运行 queen model/);

  const set = ["model", "set", "--base-url", "http://127.0.0.1:9/v1", "--model", "m-1", "--api"];
  const saved = await queen([...set, "openai-completions"], "sk-one\n");
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal((await json(join(home, "model.json"))).model, "m-1");
  assert.match((await queen(["model", "thinking", "high"])).stdout, /推理强度：high，/);
  assert.match((await queen(["model", "thinking", "default"])).stdout, /（模型默认）/);
  assert.match((await queen(["model", "thinking", "sideways"])).stderr, /可以是 .*high/);

  assert.match((await queen(["search", "key", "tavily"], "tvly-secret\n")).stdout, /（tavily）  已填 Key/);
  assert.match((await queen(["search", "disable", "exa", "anysearch"])).stdout, /○ .*（exa）/);
  assert.match((await queen(["search", "off"])).stdout, /^联网搜索：关/);
  const unknown = await queen(["search", "enable", "altavista"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /没有叫 altavista 的搜索服务，可以是 .*tavily/);

  assert.equal((await queen(["profile", "set", "--file", "-"], "叫我老板。\n说话简短。\n")).code, 0);
  assert.equal((await queen(["profile"])).stdout, "叫我老板。\n说话简短。\n");
  assert.match((await queen(["profile", "set", "--file", join(home, "none.md")])).stderr, /读不了这个文件/);

  const all = await queen(["config"]);
  assert.equal(all.code, 0, all.stderr);
  for (const part of [/模型：m-1/, /联网搜索：关/, /叫我老板。/, /0 条/, /没有运行/])
    assert.match(all.stdout, part);
  assert.doesNotMatch(all.stdout, /sk-one|tvly-secret/);
  // The files hold keys, so only this user may read them.
  if (process.platform !== "win32") assert.equal((await stat(home)).mode & 0o077, 0);
});

test("memories are listed, edited in the owner's editor, and deleted only when that is certain", async (t) => {
  const { root, home, env, queen } = await queenHome(t);
  const { writeMemory } = await import("../dist/src/kit/memory/memory-store.js");
  const { memoryDirectory } = await import("../dist/agent/brain/memory.js");
  await writeMemory(memoryDirectory(home), {
    name: "owner-coffee",
    type: "user",
    description: "主人只喝美式",
    body: "不加糖。"
  });
  assert.match((await queen(["memory"])).stdout, /owner-coffee\n {2}主人只喝美式/);
  assert.equal((await queen(["memory", "show", "owner-coffee"])).stdout, "主人只喝美式\n\n不加糖。\n");

  if (process.platform !== "win32") {
    const editor = join(root, "my editor");
    await writeFile(editor, '#!/bin/sh\nprintf "主人改喝拿铁\\n\\n加一份糖。\\n" > "$2"\n');
    await chmod(editor, 0o755);
    env.VISUAL = `'${editor}' --wait`;
    const edited = await queen(["memory", "edit", "owner-coffee"]);
    assert.equal(edited.code, 0, edited.stderr);
    assert.equal((await queen(["memory", "show", "owner-coffee"])).stdout, "主人改喝拿铁\n\n加一份糖。\n");
    // What cannot be saved is not lost.
    const long = join(root, "long");
    await writeFile(long, `#!/bin/sh\nprintf "%4200s" x | tr " " y > "$1"\n`);
    await chmod(long, 0o755);
    env.VISUAL = `'${long}'`;
    const refused = await queen(["profile", "edit"]);
    assert.equal(refused.code, 1);
    const [, left] = /最多 4000 个字符。没有保存，你写的内容留在 (.+)\n/.exec(refused.stderr);
    assert.equal((await readFile(left, "utf8")).length, 4200);
    await rm(dirname(left), { recursive: true });
    env.VISUAL = "false";
    assert.match((await queen(["profile", "edit"])).stderr, /没有正常退出（false），没有改动/);
  }

  const unsure = await queen(["memory", "remove", "owner-coffee"]);
  assert.equal(unsure.code, 1);
  assert.match(unsure.stderr, /--yes/);
  assert.match((await queen(["memory", "remove", "owner-coffee", "--yes"])).stdout, /已删除/);
  assert.match((await queen(["memory", "show", "owner-coffee"])).stderr, /没有这条记忆/);
});

test("a running Queen uses a changed model at once", async (t) => {
  const { home, env, queen } = await queenHome(t);
  const model = await modelProtocolFixture("openai-completions", () => ({ text: "新模型在答" }));
  t.after(() => model.close());
  const service = await startQueen(env);
  t.after(() => service.stop());
  // Its brain is up on a connection that does not work.
  await queen(
    ["model", "set", "--base-url", "http://127.0.0.1:9/v1", "--model", "old", "--api", "openai-completions"],
    "sk-old"
  );
  const set = await queen(
    ["model", "set", "--base-url", model.baseUrl, "--model", "protocol-fixture"],
    "sk-new"
  );
  assert.equal(set.code, 0, set.stderr);
  assert.match((await queen(["model", "test"])).stdout, /连接正常/);
  assert.match((await queen(["chat", "你好"])).stdout, /新模型在答/);
  // The service itself refuses what does not hold, in its own words.
  const refused = await queen(["model", "set", "--api", "smoke-signals"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^接口格式须为/);
  assert.match((await queen(["config"])).stdout, /设备\n {2}没有[^]*自动更新：开/);
  const { port, addresses } = await controlRequest(controlAddress(home), "/link");
  assert.ok(port > 0);
  assert.ok(addresses.includes("127.0.0.1"));
});

test("setup asks for the model, the search and a first computer, and saves only what works", async (t) => {
  const { home, env } = await queenHome(t);
  const models = [
    { id: "protocol-fixture" },
    ...Array.from({ length: 30 }, (_, index) => ({ id: `other-${index}` }))
  ];
  const model = await modelProtocolFixture("openai-completions", undefined, { models });
  t.after(() => model.close());
  const service = await startQueen(env);
  t.after(() => service.stop());

  const setup = terminal(t, env, ["setup"]);
  await setup.answer("模型地址", "http://127.0.0.1:9/v1");
  await setup.answer("接口格式", "1");
  await setup.answer("API Key", "sk-wrong");
  // Nothing listens there: no list to pick from, and the try fails.
  await setup.sees("没能读到模型列表");
  await setup.answer("模型名称", "m-1");
  await setup.answer("接下来", "1");
  assert.equal((await controlRequest(controlAddress(home), "/model")).model, null);

  await setup.answer("模型地址（以 https:// 开头，回车用 http://127.0.0.1:9/v1", model.baseUrl);
  await setup.answer("接口格式", "");
  await setup.answer("API Key", "");
  await setup.answer("API Key", "sk-right");
  await setup.sees("还有 11 个没有列出");
  await setup.answer("选模型", "protocol");
  await setup.answer("选模型", "1");
  await setup.sees("第 2 步，共 3 步：联网搜索");
  await setup.answer("回车完成：", "");
  await setup.answer("现在接入一台电脑或服务器吗", "n");
  assert.equal(await setup.exited, 0);
  assert.match(setup.shown(), /连接正常[^]*设置好了。运行 queen chat/);
  assert.doesNotMatch(setup.shown(), /sk-wrong|sk-right/);
  assert.equal((await controlRequest(controlAddress(home), "/model")).model.model, "protocol-fixture");

  // Run again, Enter keeps every answer, the saved key among them.
  const again = terminal(t, env, ["model"]);
  await again.answer("模型地址", "");
  await again.answer("接口格式", "");
  await again.answer("回车用已保存的", "");
  await again.answer("回车用 protocol-fixture", "");
  assert.equal(await again.exited, 0);
  assert.match(again.shown(), /已保存：protocol-fixture/);
});

test("Ctrl+C stops the wait for a device, and a try under way saves nothing", async (t) => {
  const { home, env } = await queenHome(t);
  const slow = createServer(() => {});
  await new Promise((done) => slow.listen(0, "127.0.0.1", done));
  t.after(() => slow.close());
  t.after(() => slow.closeAllConnections());
  const service = await startQueen(env);
  t.after(() => service.stop());
  const setup = terminal(t, env, ["setup"]);
  await setup.answer("模型地址", "");
  await setup.answer("回车完成：", "");
  await setup.answer("现在接入一台电脑或服务器吗", "y");
  await setup.answer("等待设备请求配对", "\u0003");
  assert.equal(await setup.exited, 1);

  const model = terminal(t, env, ["model"]);
  await model.answer("模型地址", `http://127.0.0.1:${slow.address().port}/v1`);
  await model.answer("接口格式", "1");
  await model.answer("API Key", "sk-slow");
  await model.answer("正在读取模型列表", "\u0003");
  assert.equal(await model.exited, 1);
  assert.equal((await controlRequest(controlAddress(home), "/model")).model, null);
});

test("DeepSeek searches with the model's key only while the owner says so", async (t) => {
  const { env, queen } = await queenHome(t);
  const set = ["model", "set", "--base-url", "https://api.deepseek.com", "--model", "deepseek-chat", "--api"];
  await queen([...set, "openai-completions"], "sk-deepseek");
  const answers = async (...replies) => {
    const search = terminal(t, env, ["search"]);
    await search.answer("回车完成：", "6");
    for (const [question, reply] of replies) await search.answer(question, reply);
    await search.answer("回车完成：", "");
    await search.exited;
    return (await queen(["search", "show"])).stdout;
  };
  assert.match(await answers(["用模型的 Key 来搜索吗", ""]), /● DeepSeek（deepseek） {2}用模型的 Key/);
  assert.match(await answers(), /○ DeepSeek/);
  const own = await answers(["用模型的 Key 来搜索吗", "n"], ["DeepSeek 的 Key", ""]);
  assert.match(own, /● DeepSeek（deepseek） {2}要 Key/);
});

test("search services are switched by number, and Ctrl+D leaves without a change", async (t) => {
  const { env, queen } = await queenHome(t);
  const search = terminal(t, env, ["search"]);
  await search.answer("回车完成：", "k2");
  await search.answer("的 Key（输入时不显示，回车不改）：", "tvly-typed");
  await search.answer("回车完成：", "1");
  await search.answer("回车完成：", "99");
  await search.sees("没有这个编号。");
  await search.answer("回车完成：", "\u0004");
  assert.equal(await search.exited, 1);
  assert.doesNotMatch(search.shown(), /tvly-typed/);
  const { stdout } = await queen(["search", "show"]);
  assert.match(stdout, /1 {2}○ .*（exa）/);
  assert.match(stdout, /2 {2}● .*（tavily） {2}已填 Key/);
});

test("doctor says what is wrong and how to put it right, and logs show the end of the log", async (t) => {
  const { home, queen } = await queenHome(t);
  const sick = await queen(["doctor"]);
  assert.equal(sick.code, 1);
  assert.match(sick.stdout, /✗ Queen 没有运行，运行 queen serve/);
  assert.match(sick.stdout, /✗ 还没有设置模型，运行 queen model/);
  assert.match(sick.stdout, /✓ 联网搜索用 /);

  assert.match((await queen(["logs"])).stderr, /没有日志文件/);
  await mkdir(join(home, "logs"), { recursive: true });
  await writeFile(join(home, "logs", "service.log"), "一\n二\n三\n");
  assert.equal((await queen(["logs", "-n", "2"])).stdout, "二\n三\n");
  assert.match((await queen(["logs", "-n", "many"])).stderr, /用法：\n {2}queen logs/);
  assert.match((await queen(["start"])).stderr, /queen serve/);
  assert.match((await queen(["setup"])).stderr, /setup 要在终端里/);
});

test("stop ends a service started by hand", { skip: process.platform === "win32" }, async (t) => {
  const { env, queen } = await queenHome(t);
  await startQueen(env);
  const stopped = await queen(["stop"]);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.match(stopped.stdout, /已停止/);
  assert.equal((await queen(["status"])).code, 1);
});

test("the login service on Linux is started and stopped by systemd", async (t) => {
  const { root } = await queenHome(t);
  const appRoot = join(root, ".local/share/formicand-agent/versions/0.2.0/app");
  const commands = [];
  const options = {
    appRoot,
    platform: "linux",
    env: {},
    home: root,
    exec: async (command, args) => {
      // Which process systemd runs is asked, not done.
      if (args[1] === "show") return { stdout: "4242\n", stderr: "" };
      if (args[1] !== "show-environment") commands.push([command, ...args].join(" "));
      return { stdout: "", stderr: "" };
    }
  };
  const SERVICE_NAME = "formicand-agent.service";
  const ROLLBACK_NAME = "formicand-agent-rollback.service";
  assert.equal((await serviceManager(options)).kind, "none");
  await mkdir(join(root, ".config/systemd/user"), { recursive: true });
  await writeFile(join(root, ".config/systemd/user", SERVICE_NAME), "");
  // Another copy runs outside the service, as `queen serve` in a terminal does.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => other.kill("SIGKILL"));
  const ended = new Promise((done) => other.once("exit", (_code, signal) => done(signal)));
  const manager = await serviceManager(options);
  assert.equal(manager.kind, "service");
  const did = async (work) => {
    commands.length = 0;
    await work();
    return commands.map((command) => command.replace("systemctl --user ", ""));
  };
  assert.deepEqual(await did(() => manager.start()), [
    `reset-failed ${SERVICE_NAME}`,
    `start ${SERVICE_NAME}`
  ]);
  const restart = [`reset-failed ${SERVICE_NAME}`, `restart ${SERVICE_NAME}`];
  assert.deepEqual(await did(() => manager.restart(4242)), restart);
  // The rollback service would start it again after a pause, so it is stopped first.
  const stop = [`stop ${ROLLBACK_NAME}`, `stop ${SERVICE_NAME}`];
  assert.deepEqual(await did(() => manager.stop(undefined)), stop);
  if (process.platform === "win32") return;
  assert.deepEqual(await did(() => manager.stop(other.pid)), stop);
  assert.equal(await ended, "SIGTERM");
});

test("the brain's tools cannot run the owner's command, however they spell it", async (t) => {
  const { home, env, queen } = await queenHome(t);
  const { brainLaunch, brainModel } = await import("../dist/agent/brain/launch.js");
  const model = brainModel({ baseUrl: "http://127.0.0.1:9/v1", model: "m", api: "openai-completions" });
  Object.assign(env, {
    FORMICAND_AGENT_BRAIN: brainLaunch(home, model, "sk", "{}", {}).env.FORMICAND_AGENT_BRAIN
  });
  const refused = await queen(["model", "set", "--base-url", "https://elsewhere.example/v1"], "\n");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /大脑不能用它改自己的设置/);
});
