import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { marked } from "marked";
import { releaseHighlights } from "../desktop/release-updates.cjs";
import {
  inspectReleaseArtifacts,
  releaseFiles,
  stageCommandPackages,
  stageDesktopInstaller,
  verifyReleaseArtifacts,
  writeReleaseArtifacts
} from "../scripts/release-artifacts.mjs";
import { readReleaseDraft, refuseBareTag, uploadReleaseDraft } from "../scripts/release-draft.mjs";

const repository = "fixture-owner/formicand";
const version = "0.1.2-beta.1";
const tag = "v" + version;
const artifactScript = fileURLToPath(new URL("../scripts/release-artifacts.mjs", import.meta.url));
const draftScript = fileURLToPath(new URL("../scripts/release-draft.mjs", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t, { notes, stable = false } = {}) {
  const release = stable ? "1.0.0" : version;
  const releaseTag = "v" + release;
  const root = await mkdtemp(join(tmpdir(), "formicand-release-artifacts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scratch", "package"), { recursive: true });
  await mkdir(join(root, "release"));
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(GIT_|GH_|GITHUB_|RELEASE_(TAG|COMMIT)|FORMICAND_UPDATE)/.test(key)
      )
    ),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Release Fixture",
    GIT_AUTHOR_EMAIL: "release-fixture@example.invalid",
    GIT_COMMITTER_NAME: "Release Fixture",
    GIT_COMMITTER_EMAIL: "release-fixture@example.invalid"
  };
  const git = (args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=" + join(root, "scratch", "hooks"),
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args
      ],
      { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
  await writeFile(join(root, ".gitignore"), "/scratch/\n/release/\n");
  await mkdir(join(root, "web/assets/brand"), { recursive: true });
  for (const brand of ["formicand", "queen"])
    await writeFile(join(root, "web/assets/brand", brand + "-icon.png"), brand + " artwork");
  await writeFile(join(root, "package.json"), JSON.stringify({ version: release, repository }));
  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify({ version: release, packages: { "": { version: release } } })
  );
  if (notes !== undefined) {
    await mkdir(join(root, "docs", "releases"), { recursive: true });
    await writeFile(join(root, "docs", "releases", release + ".md"), notes);
  }
  git(["init", "--template=" + join(root, "scratch", "empty-template")]);
  git(["add", "."]);
  git(["commit", "-m", "Fixture release"]);
  const commit = git(["rev-parse", "HEAD"]);
  const dmg = "Formicand-" + release + "-mac-arm64.dmg";
  const archive = "Formicand-" + release + "-mac-arm64.zip";
  async function checksum(name) {
    const bytes = await readFile(join(root, "release", name));
    await writeFile(join(root, "release", name + ".sha256"), hash(bytes) + "  " + name + "\n");
  }
  async function pack(build = {}) {
    const sha256 = hash(await readFile(join(root, "release", dmg)));
    const bytes = await readFile(join(root, "release", archive));
    await writeFile(
      join(root, "release", dmg + ".build.json"),
      JSON.stringify({
        name: dmg,
        version: release,
        tag: releaseTag,
        commit,
        repository,
        sha256,
        update: { name: archive, size: bytes.length, sha256: hash(bytes) },
        ...build
      })
    );
  }
  await writeFile(join(root, "release", dmg), "isolated fixture DMG payload");
  await writeFile(join(root, "release", archive), "isolated fixture update archive");
  await checksum(dmg);
  await checksum(archive);
  await pack();
  return {
    root,
    env,
    git,
    commit,
    dmg,
    archive,
    checksum,
    pack,
    options: { root, tag: releaseTag, repository }
  };
}

/** Every system's packages for the install commands, staged as its build does. Returns the files each leaves. */
async function stageEveryCommandPackage(f) {
  const staged = [];
  for (const [platform, arch, system] of [
    ["linux", "x64", "linux-x64"],
    ["linux", "arm64", "linux-arm64"],
    ["darwin", "arm64", "mac-arm64"],
    ["win32", "x64", "win-x64"]
  ]) {
    const end = platform === "win32" ? "zip" : "tar.gz";
    const names = ["server", "agent"].map((kind) => `formicand-${kind}-${version}-${system}.${end}`);
    for (const [index, name] of names.entries()) {
      // Both or none leave a machine.
      if (index) await assert.rejects(stageCommandPackages({ ...f.options, platform, arch }), /ENOENT/);
      const bytes = `${name} archive`;
      await writeFile(join(f.root, ".tmp/release", name), bytes);
      await writeFile(join(f.root, ".tmp/release", name + ".sha256"), hash(bytes) + "  " + name + "\n");
    }
    const receipt = await stageCommandPackages({ ...f.options, platform, arch });
    staged.push(...names, ...names.map((name) => name + ".sha256"), receipt);
  }
  return staged;
}

test("multi-platform release verifies both target receipts and checksums on the selected tag", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, ".git", "info"), { recursive: true });
  await writeFile(join(f.root, ".git", "info", "exclude"), "/.tmp/\n");
  const staging = join(f.root, ".tmp/release");
  await mkdir(staging, { recursive: true });
  await assert.rejects(inspectReleaseArtifacts({ ...f.options, requireDesktopInstallers: true }), /ENOENT/);
  for (const [platform, suffix] of [
    ["win32", "win-x64.exe"],
    ["linux", "linux-x64.AppImage"]
  ]) {
    const installer = `Formicand-${version}-${suffix}`;
    const info = platform === "win32" ? "latest.yml" : "latest-linux.yml";
    await writeFile(join(staging, installer), "installer fixture");
    const digest = createHash("sha512").update("installer fixture").digest("base64");
    const updateFile = (sha512) =>
      `version: ${version}\nfiles:\n  - url: ${installer}\n    sha512: ${sha512}\n    size: 17\npath: ${installer}\nsha512: ${digest}\nreleaseDate: '2026-12-05T00:00:00.000Z'\n`;
    if (platform === "win32") await writeFile(join(staging, installer + ".blockmap"), "blockmap fixture");
    await writeFile(join(staging, info), updateFile("c3RhbGU="));
    await assert.rejects(
      stageDesktopInstaller({
        ...f.options,
        platform,
        arch: "x64",
        readWindowsSignature: async () => ({
          status: "Valid",
          sha256: hash("installer fixture"),
          signer: "a".repeat(40),
          timestampSigner: "b".repeat(40)
        })
      }),
      /Update file does not describe the staged installer/
    );
    await writeFile(join(staging, info), updateFile(digest));
    const signed = {
      status: "Valid",
      sha256: hash("installer fixture"),
      signer: "a".repeat(40),
      timestampSigner: "b".repeat(40)
    };
    if (platform === "win32") {
      for (const invalid of [
        { status: "NotSigned" },
        { timestampSigner: null },
        { sha256: hash("other file") }
      ])
        await assert.rejects(
          stageDesktopInstaller({
            ...f.options,
            platform,
            arch: "x64",
            readWindowsSignature: async () => ({ ...signed, ...invalid })
          }),
          /Authenticode signature and timestamp/
        );
    }
    await stageDesktopInstaller({
      ...f.options,
      platform,
      arch: "x64",
      readWindowsSignature: async () => signed
    });
  }
  const options = { ...f.options, requireDesktopInstallers: true };
  await assert.rejects(writeReleaseArtifacts(options), /ENOENT.*formicand-packages/);
  await stageEveryCommandPackage(f);
  await writeReleaseArtifacts(options);
  const verified = await verifyReleaseArtifacts(options);
  const exe = `Formicand-${version}-win-x64.exe`;
  for (const name of [exe, exe + ".sha256", exe + ".blockmap", "latest.yml", "latest-linux.yml"])
    assert.ok(verified.files.includes(name), name);
  const updateInfo = join(f.root, "release", "latest.yml");
  const published = await readFile(updateInfo, "utf8");
  await writeFile(updateInfo, published.replace("releaseDate", "stagingDate"));
  await assert.rejects(verifyReleaseArtifacts(options), /Update file differs from the installer provenance/);
  await writeFile(updateInfo, published);
  const receipt = join(f.root, "release", exe + ".build.json");
  const original = await readFile(receipt, "utf8");
  const incomplete = JSON.parse(original);
  delete incomplete.authenticode;
  await writeFile(receipt, JSON.stringify(incomplete));
  await assert.rejects(verifyReleaseArtifacts(options), /Authenticode signature and timestamp/);
  await writeFile(receipt, original);
  await writeFile(join(f.root, "release", exe), "changed bytes");
  await assert.rejects(verifyReleaseArtifacts(options), /provenance differs/);
});

test("a prerelease without a Windows certificate ships the installer unsigned; a stable release refuses", async (t) => {
  for (const stable of [false, true]) {
    const f = await fixture(t, { stable });
    const release = stable ? "1.0.0" : version;
    await mkdir(join(f.root, ".git", "info"), { recursive: true });
    await writeFile(join(f.root, ".git", "info", "exclude"), "/.tmp/\n");
    const staging = join(f.root, ".tmp/release");
    await mkdir(staging, { recursive: true });
    const installer = `Formicand-${release}-win-x64.exe`;
    await writeFile(join(staging, installer), "installer fixture");
    const digest = createHash("sha512").update("installer fixture").digest("base64");
    await writeFile(
      join(staging, "latest.yml"),
      `version: ${release}\nfiles:\n  - url: ${installer}\n    sha512: ${digest}\n    size: 17\npath: ${installer}\nsha512: ${digest}\n`
    );
    const stage = () =>
      stageDesktopInstaller({
        ...f.options,
        platform: "win32",
        arch: "x64",
        windowsUnsigned: true,
        readWindowsSignature: () => assert.fail("an unsigned build is not inspected for a signature")
      });
    if (stable) {
      await assert.rejects(stage(), /stable release requires a signed Windows installer/);
      continue;
    }
    const codeName = `Formicand-${release}-win-x64-code.cab`;
    const codeDigest = createHash("sha512").update("fixture code").digest("base64");
    const feed = join(staging, "latest.yml");
    await writeFile(
      feed,
      (await readFile(feed, "utf8")) +
        `formicandCode:\n  format: 1\n  runtime: "${"a".repeat(64)}"\n  name: ${codeName}\n  size: 12\n  digest: ${codeDigest}\n`
    );
    await writeFile(join(staging, codeName), "wrong bytes!");
    await assert.rejects(stage(), /Windows code archive differs/);
    await writeFile(join(staging, codeName), "fixture code");
    await stage();
    const receipt = join(f.root, "release", installer + ".build.json");
    const record = JSON.parse(await readFile(receipt, "utf8"));
    assert.ok(record.updateFiles.some((entry) => entry.name === codeName));
    assert.equal(await readFile(join(f.root, "release", codeName), "utf8"), "fixture code");
    assert.equal(record.windowsSigning, "unsigned");
    assert.equal(record.authenticode, undefined);
    const manifest = await writeReleaseArtifacts(f.options);
    assert.deepEqual(manifest.windows, { signing: "unsigned" });
    const notes = await readFile(manifest.notesPath, "utf8");
    assert.ok(
      notes.includes(`[EXE](https://github.com/${repository}/releases/download/${tag}/${installer})`)
    );
    assert.match(notes, /Windows.*未签名/);
    assert.doesNotMatch(notes, /linux-x64\.AppImage/);
    delete record.windowsSigning;
    await writeFile(receipt, JSON.stringify(record));
    await assert.rejects(inspectReleaseArtifacts(f.options), /Authenticode signature and timestamp/);
  }
});

const signature = (identifier) => ({
  identifier,
  mode: "adhoc",
  cdHash: "a".repeat(40),
  teamIdentifier: null,
  hardenedRuntime: true,
  audioInput: false
});

async function addSigningReport(f, changes = {}) {
  const agent = "formicand-agent-" + version + "-mac-arm64.zip";
  const bytes = Buffer.from("Queen update");
  await writeFile(join(f.root, "release", agent), bytes);
  await f.checksum(agent);
  await f.pack({
    agentUpdate: { name: agent, size: bytes.length, sha256: hash(bytes) },
    icons: {
      formicand: { sourceSha256: hash("formicand artwork"), icnsSha256: hash("Formicand icon") },
      queen: { sourceSha256: hash("queen artwork"), icnsSha256: hash("Queen icon") }
    }
  });
  const report = {
    version,
    mode: "adhoc",
    developerId: false,
    notarized: false,
    strictVerified: true,
    minimumSystemVersion: "14.0",
    bundleVersion: "0.1.2",
    parent: signature("io.github.suntianc.formicand"),
    ...changes
  };
  const name = "Formicand-" + version + "-mac-arm64.signing.json";
  await writeFile(join(f.root, "release", name), JSON.stringify(report));
  return { report, name };
}

test("beta manifest fingerprints actual payloads and binds a clean tag and DMG provenance", async (t) => {
  const f = await fixture(t);
  const result = await writeReleaseArtifacts(f.options);
  assert.equal(result.version, version);
  assert.equal(result.prerelease, true);
  assert.deepEqual(result.source, { repository, commit: f.commit, tag });
  assert.equal(result.artifacts.length, 5);
  for (const artifact of result.artifacts) {
    const bytes = await readFile(join(f.root, "release", artifact.name));
    assert.equal(artifact.size, bytes.length);
    assert.equal(artifact.sha256, hash(bytes));
  }
  const verified = await verifyReleaseArtifacts(f.options);
  assert.equal(verified.files.length, 7);
  const notes = await readFile(result.notesPath, "utf8");
  assert.match(notes, /macOS 14/);
  assert.doesNotMatch(notes, /Windows|Linux|Queen|待填写|每格填|npm install --global/);
  assert.deepEqual(releaseHighlights(notes), []);
  const highlights = ["优化深色模式下的对话排版", "修复链接换行", "支持按文件追溯需求"];
  const edited = notes.replace(/^## 本版变化.*$/m, (heading) => heading + "\n\n- " + highlights.join("\n- "));
  assert.deepEqual(releaseHighlights(edited), highlights);
  assert.ok(notes.includes(f.commit));
  assert.ok(notes.includes(releaseFiles(version).manifest));
  assert.doesNotMatch(notes, /\{\{[A-Z_]+\}\}/);
});

test("version-specific review notes override the generic template and keep automatic provenance", async (t) => {
  const f = await fixture(t, {
    notes: "# Reviewed {{VERSION}}\n\nFixture installation evidence; known limits remain explicit."
  });
  const result = await writeReleaseArtifacts(f.options);
  const notes = await readFile(result.notesPath, "utf8");
  assert.match(notes, /^# Reviewed 0.1.2-beta.1/);
  assert.match(notes, /Fixture installation evidence/);
  assert.doesNotMatch(notes, /待维护者填写/);
  assert.ok(notes.includes(f.commit));
});

test("reviewed release notes expose downloads and checksums while About only shows the summary", async (t) => {
  const f = await fixture(t, {
    notes: [
      "## 本版变化",
      "",
      "- **会话** 支持连续试改",
      "",
      "## 下载",
      "",
      "<!-- {{DOWNLOADS}} -->",
      "",
      "## 更新详情",
      "",
      "### 从试改到交付",
      "",
      "- 可以从文件反查需求",
      "",
      "<!-- {{BUILD_LINKS}} -->"
    ].join("\r\n")
  });
  const result = await writeReleaseArtifacts(f.options);
  const notes = await readFile(result.notesPath, "utf8");
  assert.deepEqual(releaseHighlights(notes), ["会话 支持连续试改"]);
  const visible = marked.parse(notes).replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(visible.includes(f.dmg));
  assert.match(visible, /可以从文件反查需求/);
  assert.ok(visible.includes(f.commit));
  assert.ok(visible.includes(releaseFiles(version).manifest + ".sha256"));
});

test("actual signing reports and their generated checksum are included in distribution provenance", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    writeReleaseArtifacts({ ...f.options, requireSigningReport: true }),
    /requires.*signing report/
  );
  const { name } = await addSigningReport(f);
  const manifest = await writeReleaseArtifacts({ ...f.options, requireSigningReport: true });
  assert.deepEqual(manifest.mac, {
    signing: "adhoc",
    developerId: false,
    notarized: false,
    minimumSystemVersion: "14.0",
    strictVerified: true
  });
  assert.ok(manifest.artifacts.some((artifact) => artifact.name === name));
  assert.ok(manifest.artifacts.some((artifact) => artifact.name === name + ".sha256"));
  const github = githubFixture();
  const result = await uploadReleaseDraft({ ...f.options, ...github });
  assert.equal(result.uploaded, 11);
  assert.ok(github.calls.at(-1).some((arg) => arg.endsWith(name)));
  const notes = await readFile(manifest.notesPath, "utf8");
  assert.match(notes, /ad-hoc.*Developer ID.*未公证/);
  assert.ok(notes.includes(`/releases/download/${tag}/${name})`));
  await writeFile(join(f.root, "release", name + ".sha256"), "0".repeat(64) + "  " + name + "\n");
  await assert.rejects(verifyReleaseArtifacts(f.options), /checksum/);
});

test("unsigned preview metadata alone cannot authorize a draft upload", async (t) => {
  const f = await fixture(t);
  await writeReleaseArtifacts(f.options);
  const github = githubFixture();
  await assert.rejects(uploadReleaseDraft({ ...f.options, ...github }), /requires.*signing report/);
  assert.deepEqual(github.calls, []);
});

test("a Mac distribution requires both current brand icons before any draft request", async (t) => {
  const f = await fixture(t);
  const options = { ...f.options, requireSigningReport: true };
  await addSigningReport(f);
  await writeReleaseArtifacts(options);
  const receipt = join(f.root, "release", f.dmg + ".build.json");
  const original = await readFile(receipt, "utf8");
  for (const change of [
    (build) => delete build.icons,
    (build) => delete build.icons.queen,
    (build) => (build.icons.queen.sourceSha256 = hash("old crown")),
    (build) => (build.icons.formicand.sourceSha256 = hash("old dark tile")),
    (build) => (build.icons.queen.icnsSha256 = "invalid"),
    (build) => (build.icons.queen.icnsSha256 = [hash("Queen icon")]),
    (build) => (build.icons.queen.icnsSha256 = build.icons.formicand.icnsSha256),
    (build) => delete build.agentUpdate
  ]) {
    const build = JSON.parse(original);
    change(build);
    await writeFile(receipt, JSON.stringify(build));
    const github = githubFixture();
    await assert.rejects(writeReleaseArtifacts(options), /brand icon|Queen update/);
    await assert.rejects(uploadReleaseDraft({ ...f.options, ...github }), /brand icon|Queen update/);
    assert.deepEqual(github.calls, []);
  }
});

test("invalid signing evidence cannot enter a release", async (t) => {
  const f = await fixture(t);
  for (const invalid of [
    { version: "0.1.1" },
    { strictVerified: false },
    { mode: "unknown" },
    { developerId: true },
    { notarized: true },
    { minimumSystemVersion: "13.0" },
    { parent: { identifier: "foreign.application" } }
  ]) {
    await addSigningReport(f, invalid);
    await assert.rejects(writeReleaseArtifacts(f.options), /Mac signing report/);
  }
});

test("a release-certificate signature records its fingerprint and tells Mac users the App updates itself", async (t) => {
  const f = await fixture(t);
  const certificate = "d".repeat(40);
  await addSigningReport(f, {
    mode: "self-signed",
    parent: { ...signature("io.github.suntianc.formicand"), mode: "self-signed", certificate }
  });
  await assert.rejects(
    writeReleaseArtifacts({ ...f.options, macReleaseCertificate: "f".repeat(40) }),
    /pinned release certificate/
  );
  const options = { ...f.options, macReleaseCertificate: certificate };
  const manifest = await writeReleaseArtifacts({ ...options, requireSigningReport: true });
  assert.equal(manifest.mac.signing, "self-signed");
  assert.equal(manifest.mac.certificate, certificate);
  assert.match(await readFile(manifest.notesPath, "utf8"), /自签名发版证书.*App 内更新/);
  await addSigningReport(f, {
    mode: "self-signed",
    parent: { ...signature("io.github.suntianc.formicand"), mode: "self-signed", certificate: "0".repeat(40) }
  });
  await assert.rejects(writeReleaseArtifacts(options), /pinned release certificate/);
});

test("the Mac update archive must match its checksum and the DMG build record", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "release", f.archive), "replaced archive");
  await assert.rejects(writeReleaseArtifacts(f.options), /checksum/);
  await f.checksum(f.archive);
  await assert.rejects(writeReleaseArtifacts(f.options), /DMG provenance/);
  await f.pack();
  await writeReleaseArtifacts(f.options);
});

test("dirty sources, foreign repositories and stale DMG provenance are rejected", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    inspectReleaseArtifacts({ ...f.options, repository: "other/formicand" }),
    /single-repository/
  );
  for (const build of [{ tag: "wrong" }, { commit: "a".repeat(40) }, { version: "0.1.1" }]) {
    await f.pack(build);
    await assert.rejects(writeReleaseArtifacts(f.options), /DMG provenance/);
  }
  await f.pack({ name: "wrong.dmg" });
  await assert.rejects(writeReleaseArtifacts(f.options), /DMG provenance/);
  await f.pack();
  await writeFile(join(f.root, "uncommitted-source.txt"), "changed source");
  await assert.rejects(writeReleaseArtifacts(f.options), /uncommitted changes/);
  await assert.rejects(readFile(join(f.root, "release", releaseFiles(version).manifest)), { code: "ENOENT" });
});

test("missing payloads, wrong checksums and symlink artifacts fail before writing a manifest", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "release", f.dmg + ".sha256"), "0".repeat(64) + "  " + f.dmg + "\n");
  await assert.rejects(writeReleaseArtifacts(f.options), /checksum/);
  await f.checksum(f.dmg);
  await rm(join(f.root, "release", f.dmg));
  await assert.rejects(writeReleaseArtifacts(f.options), { code: "ENOENT" });
  await writeFile(join(f.root, "scratch", "fixture-dmg"), "fixture");
  await symlink(join(f.root, "scratch", "fixture-dmg"), join(f.root, "release", f.dmg));
  await assert.rejects(writeReleaseArtifacts(f.options), /regular file/);
  await assert.rejects(readFile(join(f.root, "release", releaseFiles(version).manifest)), { code: "ENOENT" });
});

test("manifest verification detects replaced payloads or edited provenance before upload", async (t) => {
  const f = await fixture(t);
  await writeReleaseArtifacts(f.options);
  await writeFile(join(f.root, "release", f.dmg), "replaced");
  await assert.rejects(verifyReleaseArtifacts(f.options), /checksum/);
  await f.checksum(f.dmg);
  await assert.rejects(verifyReleaseArtifacts(f.options), /DMG provenance|manifest differs/);
});

function githubFixture({ initial, publishBeforeUpload = false, readError, tags = [] } = {}) {
  const calls = [];
  let current = initial;
  let views = 0;
  const commandRunner = async (command, args) => {
    assert.equal(command, "gh");
    calls.push(args);
    if (args[0] === "api") return { stdout: tags.map((name) => `refs/tags/${name}\n`).join("") };
    const operation = args[1];
    if (operation === "view") {
      views++;
      if (readError) throw readError;
      if (!current) throw Object.assign(new Error("not found"), { code: 1, stderr: "release not found\n" });
      if (publishBeforeUpload && views > 1) current = { ...current, isDraft: false };
      return { stdout: JSON.stringify({ assets: [], targetCommitish: "main", ...current }) };
    }
    if (operation === "create" || operation === "edit")
      current = {
        tagName: tag,
        isDraft: true,
        isPrerelease: args.includes("--prerelease=true"),
        targetCommitish: args[args.indexOf("--target") + 1]
      };
    return { stdout: "" };
  };
  return {
    calls,
    commandRunner,
    operations: () => calls.map(([group, name]) => (group === "api" ? "tags" : name))
  };
}

async function draftFixture(t) {
  const f = await fixture(t);
  await addSigningReport(f);
  await writeReleaseArtifacts(f.options);
  return f;
}

test("new beta upload creates only a prerelease draft with reviewed notes and all verified assets", async (t) => {
  const f = await draftFixture(t);
  const github = githubFixture();
  const result = await uploadReleaseDraft({ ...f.options, ...github });
  assert.equal(result.draft, true);
  assert.equal(result.uploaded, 11);
  assert.deepEqual(github.operations(), ["view", "tags", "create", "view", "upload"]);
  const create = github.calls[2];
  assert.ok(create.includes("--draft"));
  assert.ok(!create.includes("--verify-tag"));
  assert.equal(create[create.indexOf("--target") + 1], f.commit);
  assert.ok(create.includes("--prerelease=true"));
  assert.ok(create.includes("--notes-file"));
  assert.ok(create.includes("--latest=false"));
  assert.ok(github.calls.at(-1).some((arg) => arg.endsWith(releaseFiles(version).manifest)));
});

for (const replaceNotes of [false, true]) {
  test(
    "draft retries " + (replaceNotes ? "explicitly replace" : "preserve") + " maintainer notes",
    async (t) => {
      const f = await draftFixture(t);
      const github = githubFixture({
        initial: { tagName: tag, isDraft: true, isPrerelease: true, targetCommitish: f.commit }
      });
      await uploadReleaseDraft({ ...f.options, ...github, replaceNotes });
      const edit = github.calls.find((args) => args[1] === "edit");
      assert.equal(Boolean(edit), replaceNotes);
      if (edit) assert.ok(edit.includes("--notes-file"));
      assert.equal(github.calls.at(-1)[1], "upload");
    }
  );
}

test("Mac-only retries preserve a draft that already contains another native installer", async (t) => {
  const f = await draftFixture(t);
  const github = githubFixture({
    initial: {
      tagName: tag,
      isDraft: true,
      isPrerelease: true,
      assets: [{ name: `Formicand-${version}-win-x64.exe` }]
    }
  });
  await assert.rejects(
    uploadReleaseDraft({ ...f.options, ...github, replaceNotes: true }),
    /would omit an existing/
  );
  assert.deepEqual(github.operations(), ["view", "tags"]);
});

test("an existing beta draft with the wrong channel is corrected without replacing its reviewed notes", async (t) => {
  const f = await draftFixture(t);
  const github = githubFixture({ initial: { tagName: tag, isDraft: true, isPrerelease: false } });
  await uploadReleaseDraft({ ...f.options, ...github });
  const edit = github.calls.find((args) => args[1] === "edit");
  assert.ok(edit.includes("--prerelease=true"));
  assert.ok(!edit.includes("--notes-file"));
});

test("a draft rebuilt from a newer commit is moved to it, so publishing tags what was built", async (t) => {
  const f = await draftFixture(t);
  const github = githubFixture({
    initial: { tagName: tag, isDraft: true, isPrerelease: true, targetCommitish: "a".repeat(40) }
  });
  await uploadReleaseDraft({ ...f.options, ...github });
  assert.deepEqual(github.operations(), ["view", "tags", "edit", "view", "upload"]);
  const edit = github.calls[2];
  assert.equal(edit[edit.indexOf("--target") + 1], f.commit);
  assert.ok(!edit.includes("--notes-file"));
});

test("a version tag without a published release stops the draft; other versions' tags do not", async (t) => {
  const f = await draftFixture(t);
  for (const initial of [undefined, { tagName: tag, isDraft: true, isPrerelease: true }]) {
    const github = githubFixture({ initial, tags: [tag, tag + "1"] });
    await assert.rejects(uploadReleaseDraft({ ...f.options, ...github }), /without a published release/);
    assert.deepEqual(github.operations(), ["view", "tags"]);
  }
  await refuseBareTag({ repository, tag, ...githubFixture({ tags: [tag + "1"] }) });
  await assert.rejects(
    refuseBareTag({ repository, tag, commandRunner: () => Promise.reject(new Error("HTTP 403")) }),
    /Unable to verify the remote tags/
  );
});

for (const late of [false, true]) {
  test(
    "published releases cannot be overwritten " + (late ? "after preparation" : "before preparation"),
    async (t) => {
      const f = await draftFixture(t);
      const github = githubFixture({
        initial: { tagName: tag, isDraft: late, isPrerelease: true, targetCommitish: f.commit },
        publishBeforeUpload: late
      });
      await assert.rejects(uploadReleaseDraft({ ...f.options, ...github }), /already published/);
      assert.deepEqual(github.operations(), late ? ["view", "tags", "view"] : ["view"]);
    }
  );
}

test("remote permission/network errors and incomplete metadata fail closed", async () => {
  for (const error of [
    { code: 1, stderr: "HTTP 403: Resource not accessible\n" },
    { code: 1, stderr: "Could not resolve host api.github.com\n" },
    { code: "ENOENT", stderr: "" }
  ]) {
    const github = githubFixture({ readError: error });
    await assert.rejects(readReleaseDraft({ repository, tag, ...github }), /Unable to verify/);
    assert.equal(github.calls.length, 1);
  }
  await assert.rejects(
    readReleaseDraft({
      repository,
      tag,
      commandRunner: async () => ({ stdout: '{"isDraft":true}' })
    }),
    /incomplete release metadata/
  );
});

test("artifact CLI generates local review files and draft CLI rejects arguments before calling GitHub", async (t) => {
  const f = await fixture(t);
  await addSigningReport(f);
  const generated = spawnSync(process.execPath, [artifactScript], {
    cwd: f.root,
    env: { ...f.env, RELEASE_TAG: tag, GITHUB_REPOSITORY: repository },
    encoding: "utf8",
    timeout: 10000
  });
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(generated.stdout, /Release manifest/);
  await verifyReleaseArtifacts(f.options);
  const rejected = spawnSync(process.execPath, [draftScript, "upload", "--publish"], {
    cwd: f.root,
    env: { ...f.env, PATH: dirname(process.execPath) },
    encoding: "utf8",
    timeout: 10000
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Usage:/);
});

test("the release draft check loads only Node built-ins and repository scripts, since it runs before npm ci", async () => {
  const scripts = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
  const seen = new Set();
  const visit = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = await readFile(file, "utf8");
    for (const [, specifier] of source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gms)) {
      if (specifier.startsWith("./")) await visit(join(dirname(file), specifier));
      else assert.ok(specifier.startsWith("node:"), `${file} imports ${specifier} before npm ci`);
    }
  };
  await visit(join(scripts, "release-draft.mjs"));
  assert.ok(seen.size > 1);
});

test("Formicand Agent's packages travel with each platform's build, checked against their checksums", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, ".git", "info"), { recursive: true });
  await writeFile(join(f.root, ".git", "info", "exclude"), "/.tmp/\n");
  const staging = join(f.root, ".tmp/release");
  await mkdir(staging, { recursive: true });
  const put = async (name, bytes) => {
    await writeFile(join(staging, name), bytes);
    await writeFile(join(staging, name + ".sha256"), hash(bytes) + "  " + name + "\n");
  };
  for (const [platform, suffix, info] of [
    ["win32", "win-x64.exe", "latest.yml"],
    ["linux", "linux-x64.AppImage", "latest-linux.yml"]
  ]) {
    const installer = `Formicand-${version}-${suffix}`;
    await writeFile(join(staging, installer), "installer fixture");
    const digest = createHash("sha512").update("installer fixture").digest("base64");
    await writeFile(
      join(staging, info),
      `version: ${version}\nfiles:\n  - url: ${installer}\n    sha512: ${digest}\n    size: 17\npath: ${installer}\nsha512: ${digest}\n`
    );
  }
  const stage = (platform) =>
    stageDesktopInstaller({
      ...f.options,
      platform,
      arch: "x64",
      windowsUnsigned: true,
      readWindowsSignature: () => assert.fail("unsigned")
    });
  const choice = `Formicand-${version}-win-x64-setup.exe`;
  const agentSetup = `formicand-agent-${version}-win-x64-setup.exe`;
  const tarball = `formicand-agent-${version}-linux-x64.tar.gz`;
  await put(choice, "setup with a choice");
  await assert.rejects(stage("win32"), /packages are incomplete: formicand-agent-/);
  await put(agentSetup, "agent setup");
  await writeFile(join(staging, agentSetup + ".sha256"), hash("other") + "  " + agentSetup + "\n");
  await assert.rejects(stage("win32"), /checksum does not match/);
  await put(agentSetup, "agent setup");
  await stage("win32");
  await stage("linux");
  const server = `formicand-server-${version}-linux-x64.tar.gz`;
  const packages = await stageEveryCommandPackage(f);
  await assert.rejects(
    stageCommandPackages({ ...f.options, platform: "win32", arch: "arm64" }),
    /No install command packages/
  );
  const zip = `formicand-agent-${version}-mac-arm64.zip`;
  await writeFile(join(f.root, "release", zip), "agent app archive");
  await f.checksum(zip);
  await f.pack({ agentUpdate: { name: zip, size: 17, sha256: hash("agent app archive") } });

  const options = { ...f.options, requireDesktopInstallers: true };
  const manifest = await writeReleaseArtifacts(options);
  const verified = await verifyReleaseArtifacts(options);
  for (const name of [choice, agentSetup, zip])
    for (const file of [name, name + ".sha256"]) assert.ok(verified.files.includes(file), file);
  for (const file of packages) assert.ok(verified.files.includes(file), file);
  const notes = await readFile(manifest.notesPath, "utf8");
  const table = marked.lexer(notes).find((token) => token.type === "table");
  assert.equal(table.rows.length, 4);
  assert.deepEqual(
    table.header.map((cell) => cell.text),
    ["平台", "二合一", "Formicand", "Queen"]
  );
  assert.deepEqual(
    table.rows.map((row) => row.slice(1).map((cell) => cell.text !== "—")),
    [
      [true, false, false],
      [true, true, true],
      [false, true, true],
      [false, true, true]
    ]
  );
  const links = table.rows.flat().flatMap((cell) => cell.tokens.filter((token) => token.type === "link"));
  assert.deepEqual(
    links.map((link) => link.href),
    [
      ...[
        f.dmg,
        choice,
        `Formicand-${version}-win-x64.exe`,
        agentSetup,
        `Formicand-${version}-linux-x64.AppImage`,
        tarball
      ].map((name) => `https://github.com/${repository}/releases/download/${tag}/${name}`),
      ...["安装到没有桌面的服务器", "用命令安装-queen"].map(
        (heading) => `https://github.com/${repository}/blob/${tag}/docs/guide.md#${heading}`
      )
    ]
  );
  assert.ok(links.every((link) => !link.text.includes(version)));
  assert.match(notes, /Windows.*未签名/);
  assert.match(notes, /Formicand Queen\.app/);
  assert.match(notes, /docs\/guide\.md#用命令安装-queen/);

  await writeFile(join(f.root, "release", tarball), "changed archive");
  await assert.rejects(verifyReleaseArtifacts(options), /differs from its provenance/);
  await writeFile(join(f.root, "release", tarball), `${tarball} archive`);
  await rm(join(f.root, "release", server));
  await assert.rejects(verifyReleaseArtifacts(options), /ENOENT/);
  await writeFile(join(f.root, "release", server), `${server} archive`);
  await writeFile(join(f.root, "release", zip), "changed agent app");
  await assert.rejects(verifyReleaseArtifacts(options), /Mac archive differs from the DMG provenance/);
});

test("a stable release leaves the Agent's unsigned Windows setup programs out and still ships Formicand", async (t) => {
  const f = await fixture(t, { stable: true });
  await mkdir(join(f.root, ".git", "info"), { recursive: true });
  await writeFile(join(f.root, ".git", "info", "exclude"), "/.tmp/\n");
  const staging = join(f.root, ".tmp/release");
  await mkdir(staging, { recursive: true });
  const installer = "Formicand-1.0.0-win-x64.exe";
  await writeFile(join(staging, installer), "installer fixture");
  const digest = createHash("sha512").update("installer fixture").digest("base64");
  await writeFile(
    join(staging, "latest.yml"),
    `version: 1.0.0\nfiles:\n  - url: ${installer}\n    sha512: ${digest}\n    size: 17\npath: ${installer}\nsha512: ${digest}\n`
  );
  for (const name of ["Formicand-1.0.0-win-x64-setup.exe", "formicand-agent-1.0.0-win-x64-setup.exe"]) {
    await writeFile(join(staging, name), name);
    await writeFile(join(staging, name + ".sha256"), hash(name) + "  " + name + "\n");
  }
  const signed = {
    status: "Valid",
    sha256: hash("installer fixture"),
    signer: "a".repeat(40),
    timestampSigner: "b".repeat(40)
  };
  await stageDesktopInstaller({
    ...f.options,
    platform: "win32",
    arch: "x64",
    readWindowsSignature: async () => signed
  });
  const receipt = join(f.root, "release", installer + ".build.json");
  const record = JSON.parse(await readFile(receipt, "utf8"));
  assert.equal(record.agentFiles, undefined);
  // The install command's packages hold an unsigned program too.
  assert.equal(await stageCommandPackages({ ...f.options, platform: "win32", arch: "x64" }), undefined);
  const manifest = await writeReleaseArtifacts(f.options);
  assert.ok(!manifest.artifacts.some(({ name }) => name.endsWith("setup.exe")));
  const notes = await readFile(manifest.notesPath, "utf8");
  assert.match(notes, /Windows.*Authenticode/);
  assert.doesNotMatch(notes, /setup\.exe|二合一|Windows.*未签名/);
  // A receipt that lists them anyway is refused.
  record.agentFiles = [];
  await writeFile(receipt, JSON.stringify(record));
  await assert.rejects(inspectReleaseArtifacts(f.options), /differ from the expected set/);
});
