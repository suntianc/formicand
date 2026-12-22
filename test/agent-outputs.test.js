import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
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
      outputs.began(id, new Date().toISOString());
      // A long turn's beginning is no longer in the history when it ends.
      const events = [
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
      "/home/example"
    ),
    [join(work, "weekly.md"), join(work, "out", "图.png"), inOwner, join("/home/example", "说明.txt")]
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

test("a name with spaces, brackets or a title is read as Markdown means it, and a link to elsewhere spoils nothing", async (t) => {
  const queen = await side(t);
  const names = ["My Report.pdf", "报告(1).md", "报告 (2).md", "50%.md", "说明.md"];
  for (const name of names) await writeFile(join(queen.work, name), name.endsWith(".pdf") ? "%PDF-1.7" : "x");
  const listed = await queen.says(
    `[一](${encodeURI(join(queen.work, "My Report.pdf"))}) [二](报告(1).md) [三](<报告 (2).md>) [四](50%.md)\n` +
      '[五](说明.md "给你的") `file://server/share/a.pdf` [六](file:///tmp/a%2Fb.pdf)'
  );
  assert.deepEqual(listed.map(({ name }) => name).sort(), [...names].sort());
});

test("a file too large for the link is listed without a way to open it here", async (t) => {
  const queen = await side(t);
  for (const folder of [queen.work, queen.owner]) {
    await writeFile(join(folder, "demo.mp4"), "");
    await truncate(join(folder, "demo.mp4"), 21 * 1024 * 1024);
  }
  const listed = await queen.says(`\`demo.mp4\` 和 \`${join(queen.owner, "demo.mp4")}\``);
  assert.deepEqual(
    listed.map(({ name, path, size }) => [name, path, size]),
    Array(2).fill(["demo.mp4", undefined, 21 * 1024 * 1024])
  );
  const again = new Outputs(queen.home);
  await again.open();
  assert.equal(again.list().length, 2);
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
  // Too large to be read, it is not even named.
  await writeFile(join(queen.home, "log.txt"), "");
  await truncate(join(queen.home, "log.txt"), 21 * 1024 * 1024);
  const named = ["settings.json", "log.txt"].map((name) => `\`${join(queen.home, name)}\``);
  assert.deepEqual(await queen.says(`${named.join(" ")} \`link.json\``), []);
  await assert.rejects(readFile(join(queen.home, "outputs.json")), { code: "ENOENT" });
});
