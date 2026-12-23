import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { AGENT_API, AGENT_FEATURES } from "../dist/src/kit/link/api.js";

const cli = resolve("dist/agent/cli.js");
// A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
const shortRoot = () => mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
const run = (env, command) => promisify(execFile)(process.execPath, [cli, command], { env });

/** A user whose home is `root`, with no data home named explicitly. */
function userEnvironment(root) {
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  delete env.FORMICAND_AGENT_HOME;
  return env;
}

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

test("the personal Agent serves from its own data home and refuses a second service there", async () => {
  const root = await shortRoot();
  const env = userEnvironment(root);
  const home = join(root, ".formicand-agent");
  const { child, exited } = await startService(env);
  try {
    const { stdout } = await run(env, "status");
    assert.match(stdout, /正在运行/);
    assert.ok(stdout.includes(home), stdout);
    // Nothing of Formicand's data home is created or touched.
    assert.deepEqual(await readdir(root), [".formicand-agent"]);
    await assert.rejects(run(env, "serve"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /已有 personal Agent 在运行/);
      return true;
    });
    child.kill("SIGTERM");
    assert.equal(await exited, 0);
    await assert.rejects(run(env, "status"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /没有运行/);
      return true;
    });
  } finally {
    child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "a service killed without cleanup does not block the next one",
  { skip: process.platform === "win32" && "named pipes vanish with their owner" },
  async () => {
    const root = await shortRoot();
    const env = { ...process.env, FORMICAND_AGENT_HOME: join(root, "home") };
    const first = await startService(env);
    first.child.kill("SIGKILL");
    await first.exited;
    const second = await startService(env);
    try {
      assert.match((await run(env, "status")).stdout, /正在运行/);
    } finally {
      second.child.kill("SIGKILL");
      await second.exited;
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  "a data home too long for a Unix socket is refused before anything listens",
  { skip: process.platform === "win32" },
  async () => {
    const env = { ...process.env, FORMICAND_AGENT_HOME: join("/tmp", "x".repeat(100)) };
    await assert.rejects(run(env, "serve"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /路径太长/);
      return true;
    });
  }
);

test("settings Formicand hands its own processes do not reach the personal Agent", async () => {
  const { dropInheritedSettings } = await import("../dist/agent/environment.js");
  const tools = {
    FORMICAND_BROWSER_EXECUTABLE: "/tools/browser",
    FORMICAND_PYTHON: "/tools/python",
    FORMICAND_WHISPER_MODEL: "/tools/whisper.bin"
  };
  const env = {
    ...tools,
    FORMICAND_CONNECTION_ID: "formicand-connection",
    FORMICAND_HOME: "/formicand",
    PI_CODING_AGENT_DIR: "/formicand/pi",
    FORMICAND_AGENT_HOME: "/agent",
    PATH: "/bin"
  };
  dropInheritedSettings(env);
  assert.deepEqual(env, { ...tools, FORMICAND_AGENT_HOME: "/agent", PATH: "/bin" });
});

test("an unknown command prints the usage", async () => {
  await assert.rejects(run(process.env, "nope"), (error) => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /queen <命令>/);
    return true;
  });
});

/** One request to the service's control channel, with a JSON body. */
async function control(home, method, path, body) {
  const { controlAddress } = await import("../dist/src/kit/link/local.js");
  const { request } = await import("node:http");
  const text = body === undefined ? "" : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const sent = request(
      {
        socketPath: controlAddress(home).path,
        method,
        path,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) }
      },
      (response) => {
        let data = "";
        response.setEncoding("utf8").on("data", (chunk) => (data += chunk));
        response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
      }
    );
    sent.once("error", reject);
    sent.end(text);
  });
}

test("the window reads, saves and tests the model through the service", async () => {
  const { createServer } = await import("node:http");
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  // A model service that lists two models and refuses every request, and remembers which key it saw.
  const seen = [];
  const models = createServer((request, response) => {
    seen.push([request.headers.authorization, request.headers["user-agent"]]);
    if (request.method === "GET" && request.url === "/v1/models") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ id: "m-1" }, { id: "m-2", display_name: "Model Two" }] }));
      return;
    }
    request.resume();
    response.writeHead(401, { "content-type": "application/json" }).end('{"error":"bad key"}');
  });
  await new Promise((resolve) => models.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${models.address().port}/v1`;
  const { child, exited } = await startService(env);
  try {
    assert.deepEqual(await control(home, "GET", "/model"), {
      status: 200,
      body: { model: null, hasKey: false, keyStore: "file" }
    });
    const settings = { api: "openai-completions", baseUrl, model: "m-1" };
    assert.deepEqual(await control(home, "PUT", "/model", { ...settings, baseUrl: "api.example/v1" }), {
      status: 400,
      body: { error: "模型地址须以 http:// 或 https:// 开头", field: "baseUrl" }
    });
    assert.deepEqual(await control(home, "PUT", "/model", settings), {
      status: 400,
      body: { error: "请填写 API Key", field: "apiKey" }
    });
    assert.equal((await control(home, "PUT", "/model", { ...settings, apiKey: "sk-window" })).status, 200);
    // Saving again without a key keeps the saved one.
    assert.deepEqual(await control(home, "PUT", "/model", { ...settings, model: "m-2" }), {
      status: 200,
      body: { model: { ...settings, model: "m-2" }, hasKey: true, keyStore: "file" }
    });
    assert.deepEqual((await control(home, "GET", "/model")).body.model, { ...settings, model: "m-2" });

    // A test with unsaved settings uses the saved key, and reports the refusal without the provider's words.
    const tested = await control(home, "POST", "/model/test", { ...settings, model: "m-3" });
    assert.equal(tested.status, 400);
    assert.match(tested.body.error, /认证失败/);
    const expected = ["Bearer sk-window", `Formicand-Queen/${pkg.version}`];
    assert.deepEqual(seen, [expected]);
    // The listing reads the provider's models with the saved key too.
    const listed = await control(home, "POST", "/model/list", { baseUrl, api: "openai-completions" });
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.body.models.map((model) => [model.id, model.name]),
      [
        ["m-1", undefined],
        ["m-2", "Model Two"]
      ]
    );
    assert.deepEqual(seen, [expected, expected]);
    assert.equal((await control(home, "GET", "/model")).body.model.model, "m-2");
    assert.equal((await control(home, "PUT", "/model", "[]")).status, 400);

    // The saved key was given for this server; another one is asked nothing and saved nowhere without its own.
    const elsewhere = { ...settings, baseUrl: baseUrl.replace("127.0.0.1", "localhost") };
    for (const [method, path] of [
      ["POST", "/model/list"],
      ["POST", "/model/test"],
      ["PUT", "/model"]
    ])
      assert.deepEqual(await control(home, method, path, elsewhere), {
        status: 400,
        body: { error: "API 地址换到了别的服务器，请重新填写 API Key", field: "apiKey" }
      });
    assert.deepEqual(seen, [expected, expected]);
    assert.equal((await control(home, "GET", "/model")).body.model.baseUrl, baseUrl);
    assert.equal(await readFile(join(home, "secrets", "model-key"), "utf8"), "sk-window");
    // Another path on the same server keeps the key.
    const path = { ...settings, baseUrl: baseUrl.replace("/v1", "/v2") };
    assert.equal((await control(home, "PUT", "/model", path)).body.model.baseUrl, path.baseUrl);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await new Promise((resolve) => models.close(resolve));
    // The brain the last change started may still be writing here.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("devices set the avatar and instructions, and read, edit and delete the brain's memories", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const { writeMemory } = await import("../dist/src/kit/memory/memory-store.js");
  await writeMemory(join(home, "memory"), {
    name: "reply-in-chinese",
    type: "feedback",
    description: "中文作答",
    body: "回答一律用中文。"
  });
  const { child, exited } = await startService(env);
  try {
    assert.deepEqual(await control(home, "GET", "/profile"), {
      status: 200,
      body: { avatar: "queen", instructions: "" }
    });
    assert.equal((await control(home, "PUT", "/profile", { avatar: "ant-16" })).status, 400);
    // The uploaded picture can be worn only once there is one.
    assert.equal((await control(home, "PUT", "/profile", { avatar: "image" })).status, 400);
    assert.equal(
      (await control(home, "PUT", "/profile", { image: "data:text/html;base64,PGI+" })).status,
      400
    );
    const image = "data:image/png;base64,iVBORw0KGgo=";
    assert.deepEqual(
      (await control(home, "PUT", "/profile", { image, instructions: "  叫我小孙。 " })).body,
      {
        avatar: "image",
        image,
        instructions: "叫我小孙。"
      }
    );
    // A preset replaces the picture as the avatar but keeps it to go back to, and what is left out stays.
    assert.deepEqual((await control(home, "PUT", "/profile", { avatar: "ant-03" })).body, {
      avatar: "ant-03",
      image,
      instructions: "叫我小孙。"
    });
    assert.equal((await control(home, "GET", "/profile")).body.avatar, "ant-03");

    const listed = await control(home, "GET", "/memory");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.limit, 80);
    assert.deepEqual(
      listed.body.memories.map((memory) => [memory.name, memory.type, memory.description]),
      [["reply-in-chinese", "feedback", "中文作答"]]
    );
    // An edit keeps the memory's type; a new one is about the owner.
    const edited = await control(home, "PUT", "/memory/reply-in-chinese", {
      description: "中文作答，先给结论",
      body: "回答一律用中文，先给结论。"
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.memory.type, "feedback");
    const added = await control(home, "PUT", "/memory/lives-in-tokyo", {
      description: "住在东京",
      body: "主人住在东京。"
    });
    assert.equal(added.body.memory.type, "user");
    assert.deepEqual(
      (await control(home, "GET", "/memory/reply-in-chinese")).body.memory.body,
      "回答一律用中文，先给结论。"
    );
    assert.equal(
      (await control(home, "PUT", "/memory/Bad_Name", { description: "x", body: "x" })).status,
      400
    );
    assert.equal((await control(home, "PUT", "/memory/empty", { description: "x" })).status, 400);
    assert.deepEqual(await control(home, "DELETE", "/memory/lives-in-tokyo"), {
      status: 200,
      body: { deleted: "lives-in-tokyo" }
    });
    assert.equal((await control(home, "DELETE", "/memory/lives-in-tokyo")).status, 404);
    assert.equal((await control(home, "GET", "/memory/lives-in-tokyo")).status, 404);
    assert.equal((await control(home, "GET", "/memory")).body.memories.length, 1);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await rm(root, { recursive: true, force: true });
  }
});

test("the service says its routes' version and features, and its event stream says where updates stand", async () => {
  const root = await shortRoot();
  const env = { ...userEnvironment(root), FORMICAND_AGENT_RELEASES_URL: "" };
  const socketPath = join(root, ".formicand-agent", "agent.sock");
  const { child, exited } = await startService(env);
  try {
    const status = await new Promise((resolve, reject) => {
      request({ socketPath, path: "/status" }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve(JSON.parse(text)));
      })
        .once("error", reject)
        .end();
    });
    assert.equal(status.api, AGENT_API);
    assert.deepEqual(status.features, [...AGENT_FEATURES]);
    // The stream opens with the brain's state, then the updates'.
    const opening = await new Promise((resolve, reject) => {
      const outgoing = request({ socketPath, path: "/brain/events" }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk) => {
          text += chunk;
          const lines = text.split("\n").filter(Boolean);
          if (lines.length >= 2) {
            outgoing.destroy();
            resolve(lines.slice(0, 2).map((line) => JSON.parse(line)));
          }
        });
      });
      outgoing.once("error", reject).end();
    });
    assert.equal(opening[0].type, "state");
    assert.equal(opening[1].type, "update");
    assert.equal(opening[1].current, status.version);
    assert.equal(opening[1].automatic, false);
  } finally {
    child.kill("SIGTERM");
    await exited;
    await rm(root, { recursive: true, force: true });
  }
});

test("the update commands reach the running service, and a copy that cannot replace itself says why", async () => {
  const root = await shortRoot();
  const env = { ...userEnvironment(root), FORMICAND_AGENT_RELEASES_URL: "" };
  const { child, exited } = await startService(env);
  const update = (...args) => promisify(execFile)(process.execPath, [cli, "update", ...args], { env });
  try {
    const { stdout } = await update("auto", "off");
    assert.match(stdout, /当前版本 \d+\.\d+\.\d+/);
    assert.match(stdout, /这个副本不能自己更新：/);
    assert.match(stdout, /自动更新：关/);
    assert.match((await update("auto", "on")).stdout, /自动更新：开/);
    await assert.rejects(update("check"), (error) => /关掉了检查更新/.test(error.stderr));
    await assert.rejects(update("sideways"), (error) => /用法：\n {2}queen update/.test(error.stderr));
  } finally {
    child.kill("SIGTERM");
    await exited;
    await rm(root, { recursive: true, force: true });
  }
});
