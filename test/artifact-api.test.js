import {
  registerFixtureBackend,
  forgetFixtureBackend,
  fixtureFetch
} from "./fixtures/backend-credentials.mjs";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { ProjectCatalog } from "../dist/src/workspace/project-catalog.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

test(
  "Dashboard discovers final files and preserves binary downloads, ranges and bounded Unicode previews",
  { timeout: 20000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-artifact-api-"));
    let child;
    try {
      const workspaceRoot = join(root, "workspace");
      const projectDirectory = join(root, "project");
      await mkdir(projectDirectory);
      const catalog = new ProjectCatalog(workspaceRoot);
      const project = await catalog.create({ projectName: "Artifact API", projectDirectory });
      const store = new LocalWorkspaceStore(workspaceRoot);
      await store.createTask("task", {
        goal: "artifact API regression",
        projectId: project.projectId,
        projectDirectory
      });
      const artifacts = join(workspaceRoot, "task", "artifacts");
      const candidate = join(workspaceRoot, "task", "agents", "main", "deliverables");
      await mkdir(candidate, { recursive: true });
      await writeFile(join(candidate, "candidate.md"), "not a final file");
      await writeFile(join(artifacts, "报告 说明.md"), "# 已验收\n");
      await writeFile(join(artifacts, "long.txt"), "中".repeat(400000));
      await writeFile(join(artifacts, "result.json"), '{"purpose":"user requested JSON"}');
      const binary = Buffer.from([80, 75, 3, 4, 255, 0, 128, 33]);
      await writeFile(join(artifacts, "演示 文稿.pptx"), binary);
      await writeFile(join(artifacts, "preview.pdf"), Buffer.from("%PDF-1.7\nfixture"));
      await writeFile(join(artifacts, "preview.png"), Buffer.from([137, 80, 78, 71, 0, 255]));
      await writeFile(join(root, "secret.txt"), "outside");
      await mkdir(join(projectDirectory, "src", "hazard"), { recursive: true });
      await mkdir(join(projectDirectory, "docs"), { recursive: true });
      const git = (...args) => execFileSync("git", args, { cwd: projectDirectory });
      git("init", "-q");
      await writeFile(join(projectDirectory, "src", "hazard", "HazardQuery.kt"), "fun query() = 1\n");
      await writeFile(join(projectDirectory, "src", "Other.kt"), "class Other\n");
      await writeFile(join(projectDirectory, "docs", "说明 1.md"), "# 说明\n");
      await writeFile(join(projectDirectory, "blob.bin"), Buffer.from([1, 0, 2]));
      await symlink(join(root, "secret.txt"), join(projectDirectory, "linked.txt"));
      await writeFile(join(projectDirectory, "deleted.md"), "removed from worktree");
      git("add", "--force", "--", "linked.txt", "deleted.md", "docs", "src", "blob.bin");
      await rm(join(projectDirectory, "deleted.md"));
      await symlink(join(root, "secret.txt"), join(artifacts, "escape.txt"));
      const config = join(root, "config.json");
      await writeFile(config, "{}");
      const port = await availableLocalHttpPort();
      const origin = `http://127.0.0.1:${port}`;
      const credential = registerFixtureBackend(origin);
      t.after(() => forgetFixtureBackend(origin));
      child = spawn(process.execPath, ["dist/src/cli/backend.js", "serve"], {
        cwd: resolve("."),
        stdio: "ignore",
        env: {
          ...process.env,
          FORMICAND_WORKSPACE: workspaceRoot,
          FORMICAND_HOME: join(root, "home"),
          FORMICAND_GLOBAL_INDEX: join(root, "global.json"),
          FORMICAND_CONFIG: config,
          FORMICAND_API_TOKEN: credential,
          FORMICAND_UI_PORT: String(port),
          FORMICAND_API_BASE: "",
          FORMICAND_API_KEY: ""
        }
      });
      const base = `http://127.0.0.1:${port}`;
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          if ((await fixtureFetch(`${base}/api/tasks`)).ok) break;
        } catch {
          /* wait for listener */
        }
        if (child.exitCode !== null) throw new Error("dashboard exited before listening");
        await delay(20);
      }
      const fileUrl = (name, extra = "") =>
        `${base}/api/tasks/task/artifact?path=${encodeURIComponent(name)}${extra}`;
      let detail = await (await fixtureFetch(`${base}/api/tasks/task`)).json();
      assert.equal(detail.artifacts.length, 6);
      assert.equal(
        detail.artifacts.some((entry) => /candidate|escape/.test(entry.relativePath)),
        false
      );
      assert.ok(
        detail.artifacts.some((entry) => entry.relativePath === "result.json"),
        "final JSON files must not be filtered as logs"
      );
      let preview = await (await fixtureFetch(fileUrl("报告 说明.md"))).json();
      assert.equal(preview.previewKind, "text");
      assert.equal(preview.content, "# 已验收\n");
      const oldVersion = preview.version;
      await writeFile(join(artifacts, "报告 说明.md"), "# 新版\n");
      detail = await (await fixtureFetch(`${base}/api/tasks/task`)).json();
      preview = await (await fixtureFetch(fileUrl("报告 说明.md"))).json();
      assert.notEqual(preview.version, oldVersion);
      assert.equal(preview.content, "# 新版\n");
      const long = await (await fixtureFetch(fileUrl("long.txt"))).json();
      assert.equal(long.truncated, true);
      assert.ok(Buffer.byteLength(long.content) <= 1024 * 1024);
      assert.equal(long.content.includes("\uFFFD"), false);
      const binaryPreview = await (await fixtureFetch(fileUrl("演示 文稿.pptx"))).json();
      assert.equal(binaryPreview.previewKind, "download");
      assert.equal(binaryPreview.content, undefined);
      const download = await fixtureFetch(fileUrl("演示 文稿.pptx", "&download=1"));
      assert.match(download.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''/);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), binary);
      assert.equal((await (await fixtureFetch(fileUrl("preview.pdf"))).json()).previewKind, "pdf");
      assert.equal((await (await fixtureFetch(fileUrl("preview.png"))).json()).previewKind, "image");
      const range = await fixtureFetch(fileUrl("演示 文稿.pptx", "&raw=1"), {
        headers: { range: "bytes=2-5" }
      });
      assert.equal(range.status, 206);
      assert.equal(range.headers.get("content-range"), "bytes 2-5/8");
      assert.deepEqual(Buffer.from(await range.arrayBuffer()), binary.subarray(2, 6));
      const changedRange = await fixtureFetch(fileUrl("演示 文稿.pptx", "&raw=1"), {
        headers: { range: "bytes=2-5", "if-range": '"old-revision"' }
      });
      assert.equal(changedRange.status, 200);
      assert.deepEqual(Buffer.from(await changedRange.arrayBuffer()), binary);
      const invalidRange = await fixtureFetch(fileUrl("preview.pdf", "&raw=1"), {
        headers: { range: "bytes=999-" }
      });
      assert.equal(invalidRange.status, 416);
      for (const path of [
        "../secret.txt",
        "escape.txt",
        "/etc/passwd",
        "agents/main/deliverables/candidate.md"
      ]) {
        assert.equal((await fixtureFetch(fileUrl(path))).status, 400);
      }
      const projectUrl = (name, extra = "") =>
        `${base}/api/tasks/task/project-file?path=${encodeURIComponent(name)}${extra}`;
      const source = await (await fixtureFetch(projectUrl("src/hazard/HazardQuery.kt"))).json();
      assert.equal(source.previewKind, "text");
      assert.equal(source.content, "fun query() = 1\n");
      assert.match(source.rawUrl, /project-file\?path=src%2Fhazard%2FHazardQuery\.kt&raw=1$/);
      assert.equal((await (await fixtureFetch(projectUrl("blob.bin"))).json()).previewKind, "download");
      // A small, synthetic AVIF. Only the display request may change its bytes.
      const avif = Buffer.from(
        "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKgAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAIAAAABwAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAMm1kYXQSAAoJGBE/togIaDQgMhsUx4eGZQIIIJ5QAAAARdWbCvbmbjl3QZDARmQ=",
        "base64"
      );
      const imagePath = join(root, "photo.avif");
      await writeFile(imagePath, avif);
      const photo = await (await fixtureFetch(projectUrl(imagePath))).json();
      assert.equal(photo.previewKind, "image");
      const converted = await fixtureFetch(base + photo.rawUrl);
      assert.equal(converted.headers.get("content-type"), "image/png");
      assert.equal(
        Buffer.from(await converted.arrayBuffer())
          .subarray(1, 4)
          .toString(),
        "PNG"
      );
      for (const url of [base + photo.downloadUrl, projectUrl(imagePath, "&raw=1")])
        assert.deepEqual(Buffer.from(await (await fixtureFetch(url)).arrayBuffer()), avif);
      assert.equal((await fixtureFetch(projectUrl("missing.kt"))).status, 404);
      for (const path of [".git/config", "linked.txt", "../secret.txt"])
        assert.equal((await fixtureFetch(projectUrl(path))).status, 400, path);
      // A full path previews any regular file on this machine, never a folder or a network share.
      const outside = join(root, "secret.txt");
      const outsidePreview = await (await fixtureFetch(projectUrl(outside))).json();
      assert.equal(outsidePreview.content, "outside");
      assert.equal(await (await fixtureFetch(projectUrl(outside, "&raw=1"))).text(), "outside");
      assert.equal((await fixtureFetch(projectUrl(join(root, "missing.txt")))).status, 404);
      // A linked file is read through its target, since files are opened without following links.
      await symlink(outside, join(root, "alias.txt"));
      assert.equal(
        (await (await fixtureFetch(projectUrl(join(root, "alias.txt")))).json()).content,
        "outside"
      );
      for (const path of [root, `//127.0.0.1${outside}`, "\\\\127.0.0.1\\share\\a.txt"])
        assert.equal((await fixtureFetch(projectUrl(path))).status, 400, path);
      // A full path into the project keeps the project's rules.
      assert.equal(
        (await (await fixtureFetch(projectUrl(join(projectDirectory, "src", "Other.kt")))).json()).content,
        "class Other\n"
      );
      for (const path of [join(projectDirectory, ".git", "config"), join(projectDirectory, "linked.txt")])
        assert.equal((await fixtureFetch(projectUrl(path))).status, 400, path);
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const locked = join(root, "locked.txt");
        await writeFile(locked, "private");
        await chmod(locked, 0o000);
        const refused = await fixtureFetch(projectUrl(locked));
        assert.equal(refused.status, 403);
        assert.match((await refused.json()).error, /没有权限/);
      }
      const list = `${base}/api/tasks/task/project-files`;
      const rootPage = await (await fixtureFetch(list)).json();
      assert.equal(rootPage.total, 5);
      assert.deepEqual(rootPage.rows.slice(0, 2), [
        { path: "docs", count: 1 },
        { path: "src", count: 2 }
      ]);
      assert.equal(rootPage.rows[2].path, "blob.bin");
      assert.equal(rootPage.rows[2].size, 3);
      assert.ok(rootPage.rows[2].mtimeMs > 0);
      assert.deepEqual(rootPage.rows.slice(3), [
        { path: "deleted.md", unavailable: true },
        { path: "linked.txt", unavailable: true }
      ]);
      const listPaths = async (query) =>
        (await (await fixtureFetch(list + "?" + query)).json()).rows.map((row) => row.path);
      assert.deepEqual(
        await listPaths("offset=1"),
        rootPage.rows.slice(1).map((row) => row.path)
      );
      assert.deepEqual(await listPaths("offset=5"), []);
      assert.deepEqual(await listPaths("folder=src"), ["src/hazard", "src/Other.kt"]);
      assert.deepEqual(await listPaths("q=HAZARD%2F"), ["src/hazard/HazardQuery.kt"]);
      for (const params of ["folder=..", "folder=/etc", "folder=.git", "offset=-3", "offset=3.1"])
        assert.equal((await fixtureFetch(list + "?" + params)).status, 400);
      const resolveUrl = (reference) =>
        `${base}/api/tasks/task/project-file/resolve?path=${encodeURIComponent(reference)}`;
      const resolved = async (reference) =>
        (await (await fixtureFetch(resolveUrl(reference))).json()).matches;
      assert.deepEqual(await resolved("./src/hazard/HazardQuery.kt"), ["src/hazard/HazardQuery.kt"]);
      assert.deepEqual(await resolved(join(projectDirectory, "src/Other.kt")), ["src/Other.kt"]);
      assert.deepEqual(
        await resolved(`file://localhost${pathToFileURL(join(projectDirectory, "src/Other.kt")).pathname}`),
        ["src/Other.kt"]
      );
      assert.deepEqual(
        await resolved(`${pathToFileURL(join(projectDirectory, "docs/说明 1.md")).href}#L12-L20`),
        ["docs/说明 1.md"]
      );
      assert.deepEqual(
        await resolved(`file://other-host${pathToFileURL(join(projectDirectory, "src/Other.kt")).pathname}`),
        []
      );
      assert.deepEqual(await resolved(pathToFileURL(outside).href), [outside]);
      assert.deepEqual(await resolved("hazard/HazardQuery.kt"), ["src/hazard/HazardQuery.kt"]);
      assert.deepEqual(await resolved("HazardQuery.kt"), ["src/hazard/HazardQuery.kt"]);
      assert.deepEqual(await resolved(outside), [outside]);
      // A full path that names no file, or a folder, is not answered with a same-named project file.
      assert.deepEqual(await resolved(join(root, "elsewhere", "Other.kt")), []);
      assert.deepEqual(await resolved(root), []);
      assert.deepEqual(await resolved(join(root, `${"n".repeat(300)}.md`)), []);
      assert.equal((await fixtureFetch(resolveUrl(".git/config"))).status, 400);
      const located = await (
        await fixtureFetch(`${base}/api/tasks/task/file-location?source=project&path=src%2FOther.kt`)
      ).json();
      assert.equal(located.absolutePath, join(await realpath(projectDirectory), "src", "Other.kt"));
      const outsideLocation = await fixtureFetch(
        `${base}/api/tasks/task/file-location?source=project&path=${encodeURIComponent(outside)}`
      );
      assert.equal((await outsideLocation.json()).absolutePath, await realpath(outside));
      const artifactLocation = await fixtureFetch(
        `${base}/api/tasks/task/file-location?source=artifact&path=${encodeURIComponent("报告 说明.md")}`
      );
      assert.equal(
        (await artifactLocation.json()).absolutePath,
        join(await realpath(artifacts), "报告 说明.md")
      );
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
      await rm(root, { recursive: true, force: true });
    }
  }
);
