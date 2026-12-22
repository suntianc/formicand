import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { brainPaths } from "../dist/agent/brain/launch.js";
import { namedFiles, Outputs } from "../dist/agent/outputs.js";

const AT = "2026-12-22T10:00:00.000Z";

/** Queen's data home, a folder of the owner's, and a turn that says something. */
async function side(t) {
  const root = await mkdtemp(join(tmpdir(), "fn-outputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "queen");
  const { work } = brainPaths(home);
  const owner = join(root, "owner");
  await mkdir(work, { recursive: true });
  await mkdir(owner);
  const outputs = new Outputs(home);
  await outputs.open();
  let turns = 0;
  return {
    home,
    work,
    owner,
    outputs,
    async says(...texts) {
      const id = `turn-${++turns}`;
      const events = [
        { type: "message", id, source: { from: "device" }, text: "做一份", at: new Date().toISOString() },
        ...texts.map((text) => ({
          type: "activity",
          id,
          record: {
            type: "message_end",
            occurredAt: AT,
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "`想.md`" },
                { type: "text", text }
              ]
            }
          }
        })),
        { type: "settled", id, at: AT }
      ];
      await outputs.settled(events, id, AT);
      return outputs.list();
    }
  };
}

test("the files a reply names are its links and code, not addresses or words", () => {
  const work = join(tmpdir(), "work");
  const inOwner = join(tmpdir(), "我的 文件", "表.xlsx");
  assert.deepEqual(
    namedFiles(
      `写好了 [周报](weekly.md)，还有 \`out/图.png\`、[表](<${inOwner}>)、[同一份](${pathToFileURL(inOwner).href})、` +
        "`~/说明.txt`。见 [网页](https://example.com/a.pdf)、`npm run build`、notes.md，再看 `weekly.md`",
      work,
      "/home/me"
    ),
    [join(work, "weekly.md"), join(work, "out", "图.png"), inOwner, join("/home/me", "说明.txt")]
  );
});

test("a turn's outputs are the files it wrote and named at its end", async (t) => {
  const queen = await side(t);
  await writeFile(join(queen.work, "weekly.md"), "# 周报");
  await writeFile(join(queen.work, "scratch.md"), "草稿");
  await writeFile(join(queen.work, "old.md"), "以前的");
  await utimes(join(queen.work, "old.md"), new Date(0), new Date(0));
  await writeFile(join(queen.owner, "表.csv"), "a,b");
  const listed = await queen.says(
    "先写 `scratch.md`",
    `周报在 [weekly.md](weekly.md)，参考了 \`old.md\`，表在 \`${join(queen.owner, "表.csv")}\`，\`missing.md\` 没做`
  );
  assert.deepEqual(
    listed.map(({ name, size, at, turn }) => ({ name, size, at, turn })),
    [
      { name: "weekly.md", size: 8, at: AT, turn: "turn-1" },
      { name: "表.csv", size: 3, at: AT, turn: "turn-1" }
    ]
  );
  assert.equal(listed[0].path, "work/weekly.md");
  assert.match(listed[1].path, /^references\/[0-9a-f-]{36}$/);
  assert.ok(!JSON.stringify(listed).includes(queen.owner), "where it lies stays on Queen's machine");
});

test("a file made again moves to the top under the same reference, and the list outlives a restart", async (t) => {
  const queen = await side(t);
  const table = join(queen.owner, "表.csv");
  await writeFile(table, "a,b");
  const [first] = await queen.says(`\`${table}\``);
  await writeFile(join(queen.work, "weekly.md"), "x");
  await queen.says("`weekly.md`");
  await writeFile(table, "a,b,c");
  const listed = await queen.says(`改好了 \`${table}\``);
  assert.deepEqual(
    listed.map(({ name, turn }) => [name, turn]),
    [
      ["表.csv", "turn-3"],
      ["weekly.md", "turn-2"]
    ]
  );
  assert.equal(listed[0].path, first.path);
  assert.equal(listed[0].size, 5);
  const again = new Outputs(queen.home);
  await again.open();
  assert.deepEqual(again.list(), listed);
});

test("her own data is never an output, however it is reached", async (t) => {
  const queen = await side(t);
  await writeFile(join(queen.home, "settings.json"), "{}");
  await symlink(join(queen.home, "settings.json"), join(queen.work, "link.json"));
  assert.deepEqual(await queen.says(`\`${join(queen.home, "settings.json")}\` 和 \`link.json\``), []);
  await assert.rejects(readFile(join(queen.home, "outputs.json")), { code: "ENOENT" });
});
