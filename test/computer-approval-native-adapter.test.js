import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createMacComputerApproval } from "../dist/src/gui/macos-approval.js";

async function helper(t, script) {
  const root = await mkdtemp(join(tmpdir(), "formicand-native-approval-"));
  const directory = join(root, "dist/src/gui");
  await mkdir(directory, { recursive: true });
  const source = typeof script === "function" ? script(root) : script;
  await writeFile(join(directory, "formicand-computer-use-consent"), `#!${process.execPath}\n${source}\n`, {
    mode: 0o700
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test(
  "native adapter passes the backend identity over its owned pipe without business environment",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await helper(
      t,
      `let data="";process.stdin.on("data",c=>data+=c);process.stdin.on("end",()=>{const value=JSON.parse(data);process.stdout.write(JSON.stringify({approved:value.operation==="host-approval"&&value.backendId==="backend_fixture"&&!process.env.FORMICAND_API_TOKEN}));});`
    );
    const old = process.env.FORMICAND_API_TOKEN;
    process.env.FORMICAND_API_TOKEN = "synthetic-business-token";
    try {
      const authenticate = createMacComputerApproval(root);
      assert.equal(await authenticate({ backendId: "backend_fixture" }, new AbortController().signal), true);
    } finally {
      if (old === undefined) delete process.env.FORMICAND_API_TOKEN;
      else process.env.FORMICAND_API_TOKEN = old;
    }
  }
);

test(
  "native adapter terminates its helper when approval is cancelled",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await helper(
      t,
      (directory) =>
        `const fs=require("node:fs");process.stdin.resume();process.stdin.on("end",()=>{fs.writeFileSync(${JSON.stringify(join(directory, "ready"))},"ready");setInterval(()=>{},1000);});`
    );
    const authenticate = createMacComputerApproval(root);
    const controller = new AbortController();
    const pending = authenticate({ backendId: "backend_fixture" }, controller.signal);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await readFile(join(root, "ready"));
          break;
        } catch (error) {
          if (error.code !== "ENOENT" || attempt === 200) throw error;
          await new Promise((done) => setTimeout(done, 10));
        }
      }
    } finally {
      controller.abort();
    }
    await assert.rejects(pending);
  }
);

test(
  "updating the window driver leaves the macOS consent helper byte-identical, including a clean build",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-native-update-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const sources = join(root, "src", "gui"),
      dist = join(root, "dist", "src", "gui");
    await mkdir(sources, { recursive: true });
    await copyFile("src/gui/macos-consent.swift", join(sources, "macos-consent.swift"));
    for (const name of ["macos-sharing.swift", "macos-cursor.swift", "macos-island.swift"])
      await writeFile(join(sources, name), "");
    const build = async (version) => {
      await writeFile(
        join(sources, "macos-helper.swift"),
        "@main struct Driver {static func main() {print(" + version + ")}}"
      );
      execFileSync(process.execPath, [resolve("scripts/build-computer-use.mjs")], { cwd: root });
      const binary = join(dist, "formicand-computer-use-consent");
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary]);
      assert.equal(
        execFileSync(join(dist, "formicand-computer-use"), { encoding: "utf8" }).trim(),
        String(version)
      );
      return readFile(binary);
    };
    const before = await build(1);
    assert.deepEqual(await build(2), before);
    await rm(dist, { recursive: true });
    assert.deepEqual(await build(3), before);
  }
);
