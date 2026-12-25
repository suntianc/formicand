import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, lstat, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { releaseAssetUrl, releaseRepository, validateRelease } from "./release-metadata.mjs";
import { pinnedReleaseCertificate } from "./mac-signing.mjs";
import { checkMacIconReceipt } from "./mac-release-icons.mjs";

const execute = promisify(execFile);
export const releaseFiles = (version) => ({
  manifest: "formicand-release-" + version + ".json",
  notes: "formicand-release-" + version + ".md"
});

async function regularFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.size <= 0 || !Number.isSafeInteger(info.size))
    throw new Error("Release artifact must be a nonempty regular file: " + basename(path));
  return info;
}

async function fingerprint(directory, name) {
  const path = join(directory, name);
  const info = await regularFile(path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { name, size: info.size, sha256: hash.digest("hex") };
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function checkChecksum(directory, artifact) {
  const checksum = (await readFile(join(directory, artifact.name + ".sha256"), "utf8")).trim();
  const match = /^([a-fA-F0-9]{64})[ \t]+\*?([^\r\n]+)$/.exec(checksum);
  if (!match || match[1].toLowerCase() !== artifact.sha256 || match[2] !== artifact.name)
    throw new Error("Release checksum does not match its artifact: " + artifact.name);
}

// Only native x64 candidates from the two experimental desktop builds join the desktop manifest.
const installerSuffix = { win32: "win-x64.exe", linux: "linux-x64.AppImage" };
// The installed App's updater reads this file from the release; the Windows blockmap allows partial downloads.
const updateInfoName = { win32: "latest.yml", linux: "latest-linux.yml" };

async function sha512(path) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("base64");
}

async function windowsCodeFile(directory, version) {
  // The draft check runs before npm ci, so packages load only where they are used.
  const { load } = await import("js-yaml");
  const info = load(await readFile(join(directory, "latest.yml"), "utf8"))?.formicandCode;
  if (!info) return;
  const name = `Formicand-${version}-win-x64-code.cab`;
  if (
    info.format !== 1 ||
    info.name !== name ||
    !/^[a-f0-9]{64}$/.test(info.runtime) ||
    info.size !== (await regularFile(join(directory, name))).size ||
    info.digest !== (await sha512(join(directory, name)))
  )
    throw new Error("Windows code archive differs from latest.yml");
  return name;
}

/**
 * Formicand Agent's setup programs that the Windows build adds beside the desktop installer: the one with a
 * choice and the Agent's own that its updates run. They are not Authenticode-signed yet, so only a prerelease
 * carries them.
 */
const agentPackages = {
  win32: (version) => [
    `Formicand-${version}-win-x64-setup.exe`,
    `formicand-agent-${version}-win-x64-setup.exe`
  ],
  linux: () => []
};

/** What the install commands and the updates of what they install download: the server edition and Queen. */
const commandSystems = ["linux-x64", "linux-arm64", "mac-arm64", "win-x64"];
/** The Windows packages hold a program that is not Authenticode-signed yet, so only a prerelease carries them. */
const systemsFor = (prerelease) => commandSystems.filter((system) => prerelease || !system.startsWith("win"));
const commandPackages = (version, system) =>
  ["formicand-server", "formicand-agent"].map(
    (product) => `${product}-${version}-${system}.${system.startsWith("win") ? "zip" : "tar.gz"}`
  );
const commandReceipt = (version, system) => `formicand-packages-${version}-${system}.build.json`;

/** Copies this machine's packages for the install commands, with a receipt of the commit they came from. */
export async function stageCommandPackages({
  root = process.cwd(),
  tag = process.env.RELEASE_TAG,
  platform = process.platform,
  arch = process.arch
} = {}) {
  const system = `${{ darwin: "mac", win32: "win" }[platform] ?? platform}-${arch}`;
  if (!commandSystems.includes(system)) throw new Error("No install command packages for " + system);
  const { version, commit, prerelease } = await validateRelease(root, tag);
  if (!systemsFor(prerelease).includes(system)) {
    console.warn(
      "The install command's Windows packages are not signed yet; this stable release leaves them out"
    );
    return undefined;
  }
  const built = join(root, ".tmp", "release");
  const directory = join(root, "release");
  await mkdir(directory, { recursive: true });
  const files = [];
  for (const name of commandPackages(version, system)) {
    await checkChecksum(built, await fingerprint(built, name));
    await copyFile(join(built, name), join(directory, name));
    await copyFile(join(built, name + ".sha256"), join(directory, name + ".sha256"));
    files.push(await fingerprint(directory, name));
  }
  const receipt = commandReceipt(version, system);
  await writeFile(join(directory, receipt), JSON.stringify({ tag, commit, system, files }, null, 2) + "\n");
  return receipt;
}

/** The packages for the install commands in the release folder, checked against their receipts. */
async function commandArtifacts(directory, { tag, version, commit, prerelease }, required) {
  const artifacts = [];
  for (const system of systemsFor(prerelease)) {
    const receiptName = commandReceipt(version, system);
    if (!required && !(await exists(join(directory, receiptName)))) continue;
    const receipt = await fingerprint(directory, receiptName);
    const record = JSON.parse(await readFile(join(directory, receiptName), "utf8"));
    if (record.tag !== tag || record.commit !== commit || record.system !== system)
      throw new Error("Install command packages come from another source: " + receiptName);
    for (const [index, name] of commandPackages(version, system).entries()) {
      const actual = await fingerprint(directory, name);
      const listed = record.files?.[index];
      if (listed?.name !== name || listed.sha256 !== actual.sha256 || listed.size !== actual.size)
        throw new Error("Install command package differs from its provenance: " + name);
      await checkChecksum(directory, actual);
      artifacts.push(actual, await fingerprint(directory, name + ".sha256"));
    }
    artifacts.push(receipt);
  }
  return artifacts;
}

/** Copies the Agent's packages and their checksums from the build folder; all of them or none. */
async function stageAgentPackages(built, directory, platform, version, prerelease) {
  const names = agentPackages[platform](version);
  const found = [];
  for (const name of names) if (await exists(join(built, name))) found.push(name);
  if (!found.length) return [];
  // Until the Agent's Windows setups are signed, a stable release goes out without them.
  if (platform === "win32" && !prerelease) {
    console.warn(
      "Formicand Agent's Windows setup programs are not signed yet; this stable release leaves them out"
    );
    return [];
  }
  if (found.length !== names.length)
    throw new Error(
      "Formicand Agent packages are incomplete: " + names.filter((n) => !found.includes(n)).join(", ")
    );
  const staged = [];
  for (const name of names) {
    await checkChecksum(built, await fingerprint(built, name));
    await copyFile(join(built, name), join(directory, name));
    await copyFile(join(built, name + ".sha256"), join(directory, name + ".sha256"));
    staged.push(await fingerprint(directory, name));
  }
  return staged;
}

function allowUnsignedAgent(prerelease) {
  if (!prerelease)
    throw new Error(
      "Formicand Agent's Windows setup programs are not signed yet; only a prerelease carries them"
    );
}

/** The Agent packages a receipt lists, checked against the files and their checksums. */
async function agentArtifacts(directory, record, platform, version, prerelease) {
  if (record.agentFiles === undefined) return [];
  const names = agentPackages[platform](version);
  if (
    !Array.isArray(record.agentFiles) ||
    record.agentFiles.length !== names.length ||
    record.agentFiles.some((file, index) => file?.name !== names[index])
  )
    throw new Error("Formicand Agent packages differ from the expected set: " + platform);
  if (platform === "win32") allowUnsignedAgent(prerelease);
  const artifacts = [];
  for (const file of record.agentFiles) {
    const actual = await fingerprint(directory, file.name);
    if (actual.sha256 !== file.sha256 || actual.size !== file.size)
      throw new Error("Formicand Agent package differs from its provenance: " + file.name);
    await checkChecksum(directory, actual);
    artifacts.push(actual, await fingerprint(directory, file.name + ".sha256"));
  }
  return artifacts;
}

/** The updater downloads what the update file names and checks it against the SHA-512 listed there. */
function checkUpdateInfo(text, version, name, digest) {
  const values = (key) =>
    [
      ...text.matchAll(new RegExp("^\\s*(?:- )?" + key + ":[ \\t]*['\"]?([^'\"\\r\\n]*)['\"]?[ \\t]*$", "gm"))
    ].map((match) => match[1]);
  const [declared] = values("version");
  const urls = values("url");
  const digests = values("sha512");
  if (
    declared !== version ||
    values("path")[0] !== name ||
    !urls.length ||
    urls.some((url) => url !== name) ||
    digests.length !== urls.length + 1 ||
    digests.some((value) => value !== digest)
  )
    throw new Error("Update file does not describe the staged installer: " + name);
}

/** Identify the installer written by a local desktop:dist step before release staging. */
export async function localInstallerArtifact(root, platform, startedAt) {
  const folder = platform === "darwin" ? "release" : ".tmp/release";
  const suffix = platform === "darwin" ? "mac-arm64.dmg" : installerSuffix[platform];
  if (!suffix) throw new Error("Unsupported desktop platform: " + platform);
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const name = `Formicand-${version}-${suffix}`;
  const directory = join(root, folder);
  try {
    if ((await lstat(join(directory, name))).mtimeMs < Date.parse(startedAt)) return;
    const { sha256 } = await fingerprint(directory, name);
    return { path: `${folder}/${name}`, sha256, validation: "built_not_install_verified" };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function authenticode(path) {
  const { stdout } = await execute(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      [
        "$ErrorActionPreference = 'Stop'",
        "$path = $env:FORMICAND_SIGNED_INSTALLER",
        "$signature = Get-AuthenticodeSignature -LiteralPath $path",
        "@{status=$signature.Status.ToString(); signer=$signature.SignerCertificate.Thumbprint; timestampSigner=$signature.TimeStamperCertificate.Thumbprint; sha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()} | ConvertTo-Json -Compress"
      ].join("; ")
    ],
    { env: { ...process.env, FORMICAND_SIGNED_INSTALLER: path } }
  );
  return JSON.parse(stdout);
}

function verifyWindowsSignature(report, sha256) {
  const thumbprint = /^[a-f0-9]{40}$/i;
  if (
    report?.status !== "Valid" ||
    report.sha256 !== sha256 ||
    !thumbprint.test(report.signer) ||
    !thumbprint.test(report.timestampSigner)
  )
    throw new Error(
      "Windows installer requires a valid Authenticode signature and timestamp bound to its SHA-256"
    );
}

/** Only a prerelease may ship a Windows installer without Authenticode, while no certificate is configured. */
function allowUnsignedWindows(prerelease) {
  if (!prerelease)
    throw new Error(
      "A stable release requires a signed Windows installer; unsigned builds are prerelease only"
    );
}

export async function stageDesktopInstaller({
  root = process.cwd(),
  tag = process.env.RELEASE_TAG,
  platform = process.platform,
  arch = process.arch,
  readWindowsSignature = authenticode,
  windowsUnsigned = process.env.FORMICAND_WINDOWS_UNSIGNED === "1"
} = {}) {
  if (!Object.hasOwn(installerSuffix, platform) || arch !== "x64")
    throw new Error("Expected a native Windows or Linux x64 installer");
  const source = await validateRelease(root, tag);
  const signed = platform === "win32" && !windowsUnsigned;
  if (platform === "win32" && windowsUnsigned) allowUnsignedWindows(source.prerelease);
  const directory = join(root, "release");
  const name = `Formicand-${source.version}-${installerSuffix[platform]}`;
  const candidate = join(root, ".tmp", "release", name);
  await regularFile(candidate);
  const built = join(root, ".tmp", "release");
  const updateFiles = [updateInfoName[platform]];
  if (await exists(join(built, name + ".blockmap"))) updateFiles.push(name + ".blockmap");
  for (const file of updateFiles) await regularFile(join(built, file));
  const signature = signed ? await readWindowsSignature(candidate) : undefined;
  const code = platform === "win32" && (await windowsCodeFile(built, source.version));
  let codeSignature;
  if (code) {
    updateFiles.push(code);
    if (signed) {
      codeSignature = await readWindowsSignature(join(built, code));
      verifyWindowsSignature(codeSignature, (await fingerprint(built, code)).sha256);
      if (codeSignature.signer !== signature.signer)
        throw new Error("Windows code archive signer differs from installer");
    }
  }
  if (signed)
    verifyWindowsSignature(signature, (await fingerprint(join(root, ".tmp", "release"), name)).sha256);
  await mkdir(directory, { recursive: true });
  await copyFile(candidate, join(directory, name));
  const artifact = await fingerprint(directory, name);
  if (signed) verifyWindowsSignature(signature, artifact.sha256);
  await writeFile(join(directory, name + ".sha256"), `${artifact.sha256}  ${name}\n`);
  for (const file of updateFiles) await copyFile(join(built, file), join(directory, file));
  const agentFiles = await stageAgentPackages(built, directory, platform, source.version, source.prerelease);
  checkUpdateInfo(
    await readFile(join(directory, updateFiles[0]), "utf8"),
    source.version,
    name,
    await sha512(join(directory, name))
  );
  const updates = await Promise.all(updateFiles.map((file) => fingerprint(directory, file)));
  await writeFile(
    join(directory, name + ".build.json"),
    JSON.stringify(
      {
        tag,
        commit: source.commit,
        platform,
        arch,
        ...artifact,
        updateFiles: updates,
        ...(agentFiles.length ? { agentFiles } : {}),
        ...(signature ? { authenticode: signature } : {}),
        ...(codeSignature ? { codeAuthenticode: codeSignature } : {}),
        ...(platform === "win32" && !signed ? { windowsSigning: "unsigned" } : {})
      },
      null,
      2
    ) + "\n"
  );
  return name;
}

function macSigningReport(report, version, pinnedCertificate) {
  const developerId = report?.mode === "developer-id";
  if (
    report?.version !== version ||
    !["adhoc", "self-signed", "developer-id"].includes(report.mode) ||
    report.developerId !== developerId ||
    report.strictVerified !== true ||
    report.minimumSystemVersion !== "14.0" ||
    report.notarized !== (developerId ? null : false) ||
    typeof report.bundleVersion !== "string" ||
    !report.bundleVersion
  )
    throw new Error("Mac signing report differs from the release version or validated distribution mode");
  const signature = report.parent;
  if (
    signature?.identifier !== "io.github.suntianc.formicand" ||
    signature.mode !== report.mode ||
    signature.hardenedRuntime !== true ||
    signature.audioInput !== false ||
    !/^[a-f0-9]{40,64}$/.test(signature.cdHash ?? "")
  )
    throw new Error("Mac signing report is missing its verified App signature or permits audio input");
  if (developerId && (!signature.teamIdentifier || signature.teamIdentifier === "not set"))
    throw new Error("Mac signing report is missing its Developer ID team");
  const certificate = report.mode === "self-signed" ? signature.certificate : undefined;
  if (report.mode === "self-signed" && (!pinnedCertificate || certificate !== pinnedCertificate))
    throw new Error("Mac signing report does not name the pinned release certificate fingerprint");
  return {
    signing: report.mode,
    ...(certificate ? { certificate } : {}),
    developerId,
    notarized: report.notarized,
    minimumSystemVersion: report.minimumSystemVersion,
    strictVerified: true
  };
}

/** Validate actual artifacts against their tag and desktop build provenance before writing metadata. */
export async function inspectReleaseArtifacts({
  root = process.cwd(),
  tag = process.env.RELEASE_TAG,
  repository,
  requireSigningReport = false,
  requireDesktopInstallers = process.env.RELEASE_ALL_DESKTOP === "1",
  prepareSigningChecksum = false,
  macReleaseCertificate
} = {}) {
  const metadata = await validateRelease(root, tag);
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const sourceRepository = releaseRepository(pkg.repository);
  if (repository !== undefined && releaseRepository(repository) !== sourceRepository)
    throw new Error(
      "Release repository differs from package.repository; single-repository releases are required"
    );
  const directory = resolve(root, "release");
  const dmg = "Formicand-" + metadata.version + "-mac-arm64.dmg";
  const archive = "Formicand-" + metadata.version + "-mac-arm64.zip";
  const signingName = "Formicand-" + metadata.version + "-mac-arm64.signing.json";
  const hasSigning = await exists(join(directory, signingName));
  if (requireSigningReport && !hasSigning)
    throw new Error("Mac distribution requires the actual package signing report");
  let mac;
  if (hasSigning) {
    await regularFile(join(directory, signingName));
    const report = JSON.parse(await readFile(join(directory, signingName), "utf8"));
    mac = macSigningReport(
      report,
      metadata.version,
      report?.mode === "self-signed"
        ? (macReleaseCertificate ?? (await pinnedReleaseCertificate(root)))
        : undefined
    );
  }
  const names = [dmg, dmg + ".sha256", dmg + ".build.json", archive, archive + ".sha256"];
  const artifacts = await Promise.all(names.map((name) => fingerprint(directory, name)));
  let windows;

  for (const [platform, suffix] of Object.entries(installerSuffix)) {
    const name = `Formicand-${metadata.version}-${suffix}`;
    const receiptName = name + ".build.json";
    if (
      !requireDesktopInstallers &&
      !(await exists(join(directory, receiptName))) &&
      !(await exists(join(directory, name)))
    )
      continue;
    const installer = await fingerprint(directory, name);
    const receipt = await fingerprint(directory, receiptName);
    const record = JSON.parse(await readFile(join(directory, receiptName), "utf8"));
    if (
      record.tag !== tag ||
      record.commit !== metadata.commit ||
      record.platform !== platform ||
      record.arch !== "x64" ||
      record.name !== name ||
      record.sha256 !== installer.sha256 ||
      record.size !== installer.size
    )
      throw new Error("Installer provenance differs from the release source: " + name);
    if (platform === "win32" && record.windowsSigning === "unsigned") {
      allowUnsignedWindows(metadata.prerelease);
      windows = { signing: "unsigned" };
    } else if (platform === "win32") {
      verifyWindowsSignature(record.authenticode, installer.sha256);
      windows = { signing: "authenticode" };
    }
    await checkChecksum(directory, installer);
    artifacts.push(installer, await fingerprint(directory, name + ".sha256"), receipt);
    const allowed = [updateInfoName[platform], name + ".blockmap"];
    const code = platform === "win32" && (await windowsCodeFile(directory, metadata.version));
    if (code) {
      allowed.push(code);
      if (!record.updateFiles?.some((file) => file.name === code))
        throw new Error("Missing Windows code archive receipt");
      if (record.authenticode) {
        verifyWindowsSignature(record.codeAuthenticode, (await fingerprint(directory, code)).sha256);
        if (record.codeAuthenticode.signer !== record.authenticode.signer)
          throw new Error("Windows code archive signer differs from installer");
      }
    }
    if (!Array.isArray(record.updateFiles) || record.updateFiles[0]?.name !== allowed[0])
      throw new Error("Installer provenance is missing its update file: " + name);
    for (const file of record.updateFiles) {
      const actual = allowed.includes(file?.name) ? await fingerprint(directory, file.name) : undefined;
      if (!actual || actual.sha256 !== file.sha256 || actual.size !== file.size)
        throw new Error("Update file differs from the installer provenance: " + name);
      artifacts.push(actual);
    }
    checkUpdateInfo(
      await readFile(join(directory, allowed[0]), "utf8"),
      metadata.version,
      name,
      await sha512(join(directory, name))
    );
    const extras = await agentArtifacts(directory, record, platform, metadata.version, metadata.prerelease);
    artifacts.push(...extras);
    if (hasSigning) {
      // The draft preflight runs before npm ci. Load the native file readers only for a distribution.
      const { verifyInstallerIcons } = await import("./desktop-release-icons.mjs");
      await verifyInstallerIcons({
        root,
        platform,
        installer: join(directory, name),
        setups:
          platform === "win32" && extras.length
            ? agentPackages.win32(metadata.version).map((file) => join(directory, file))
            : []
      });
    }
  }

  artifacts.push(...(await commandArtifacts(directory, { ...metadata, tag }, requireDesktopInstallers)));

  if (hasSigning) {
    const signing = await fingerprint(directory, signingName);
    artifacts.push(signing);
    if (prepareSigningChecksum) {
      const content = signing.sha256 + "  " + signingName + "\n";
      artifacts.push({
        name: signingName + ".sha256",
        size: Buffer.byteLength(content),
        sha256: createHash("sha256").update(content).digest("hex")
      });
    } else {
      await checkChecksum(directory, signing);
      artifacts.push(await fingerprint(directory, signingName + ".sha256"));
    }
  }
  const lookup = (name) => artifacts.find((artifact) => artifact.name === name);
  await checkChecksum(directory, lookup(dmg));
  await checkChecksum(directory, lookup(archive));
  const build = JSON.parse(await readFile(join(directory, dmg + ".build.json"), "utf8"));
  if (
    build.name !== dmg ||
    build.tag !== tag ||
    build.version !== metadata.version ||
    build.commit !== metadata.commit ||
    build.repository !== sourceRepository ||
    build.sha256 !== lookup(dmg).sha256 ||
    build.update?.name !== archive ||
    build.update.sha256 !== lookup(archive).sha256 ||
    build.update.size !== lookup(archive).size
  )
    throw new Error("DMG provenance differs from the clean release tag or artifact");
  if (hasSigning || build.icons !== undefined) {
    if (!build.agentUpdate) throw new Error("Missing Queen update archive in the Mac build receipt");
    await checkMacIconReceipt(root, build.icons);
  }
  // The personal Agent App, also in the DMG, updates from its own archive.
  if (build.agentUpdate !== undefined) {
    const name = "formicand-agent-" + metadata.version + "-mac-arm64.zip";
    const agent = await fingerprint(directory, name);
    if (
      build.agentUpdate?.name !== name ||
      build.agentUpdate.sha256 !== agent.sha256 ||
      build.agentUpdate.size !== agent.size
    )
      throw new Error("Formicand Agent's Mac archive differs from the DMG provenance");
    await checkChecksum(directory, agent);
    artifacts.push(agent, await fingerprint(directory, name + ".sha256"));
  }
  return {
    schemaVersion: 1,
    version: metadata.version,
    prerelease: metadata.prerelease,
    source: { repository: sourceRepository, commit: metadata.commit, tag },
    ...(mac ? { mac } : {}),
    ...(windows ? { windows } : {}),
    artifacts
  };
}

/** Link to the installers people should open: Formicand with Queen, or either alone. Never the updater's payloads. */
function downloads(manifest, macNotice) {
  const { version, source } = manifest;
  const files = new Map(manifest.artifacts.map((file) => [file.name, file]));
  const link = (label, name) => {
    const size = Math.round(files.get(name).size / 1024 ** 2);
    const url = releaseAssetUrl(source.repository, source.tag, name);
    return `[${label}](${url})${size ? ` · ${size}&nbsp;MiB` : ""}`;
  };
  const rows = [];
  const instructions = [];
  const dmg = `Formicand-${version}-mac-arm64.dmg`;
  const choice = `Formicand-${version}-win-x64-setup.exe`;
  const agentSetup = `formicand-agent-${version}-win-x64-setup.exe`;
  const exe = `Formicand-${version}-win-x64.exe`;
  const appImage = `Formicand-${version}-linux-x64.AppImage`;
  const agent = `formicand-agent-${version}-linux-x64.tar.gz`;

  if (files.has(dmg)) {
    const queen = files.has(`formicand-agent-${version}-mac-arm64.zip`);
    const apps = queen ? "Formicand.app 或 Formicand Queen.app" : "Formicand.app";
    const platform = "macOS 14+ · Apple Silicon";
    rows.push(queen ? { platform, both: link("DMG", dmg) } : { platform, app: link("DMG", dmg) });
    instructions.push(`- **macOS** 将 ${apps} 拖入「应用程序」。${macNotice}`);
  }
  if (files.has(exe)) {
    const optional = files.has(choice);
    const windowsNotice =
      optional || manifest.windows?.signing === "unsigned"
        ? "安装包未签名，可用同名的 `.sha256` 文件校验。"
        : "安装包已通过 Authenticode 签名校验。";
    rows.push({
      platform: "Windows 10 / 11 · x64",
      both: optional && link("EXE", choice),
      app: link("EXE", exe),
      queen: optional && link("EXE", agentSetup)
    });
    const select = optional
      ? "二合一默认安装 Formicand 和 Queen（Formicand Agent），安装时可以取消其中一个。"
      : "";
    instructions.push(`- **Windows** ${select}${windowsNotice}`);
  }
  if (files.has(appImage)) {
    const queen = files.has(agent);
    rows.push({
      platform: "Linux · x64（实验性）",
      app: link("AppImage", appImage),
      queen: queen && link("tar.gz", agent)
    });
    const guide = `https://github.com/${source.repository}/blob/${source.tag}/docs/guide.md#用命令安装-queen`;
    instructions.push(
      "- **Linux** 为 AppImage 添加执行权限，放在可写目录以便应用内更新。" +
        (queen ? `[安装 Queen](${guide})` : "")
    );
  }
  if (files.has(`formicand-server-${version}-linux-x64.tar.gz`)) {
    const guide = `https://github.com/${source.repository}/blob/${source.tag}/docs/guide.md`;
    rows.push({
      platform: "没有桌面的服务器 · Linux、macOS、Windows",
      app: `[安装命令](${guide}#安装到没有桌面的服务器)`,
      queen: `[安装命令](${guide}#用命令安装-queen)`
    });
  }
  // A release without Queen has one column of downloads.
  const columns = [
    ["platform", "平台"],
    ["both", "二合一"],
    ["app", "Formicand"],
    ["queen", "Queen"]
  ].filter(([key]) => rows.some((row) => row[key]));
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [
    line(columns.map(([, title]) => title)),
    line(columns.map(() => "---")),
    ...rows.map((row) => line(columns.map(([key]) => row[key] || "—"))),
    "",
    "<details>",
    "<summary>安装与签名</summary>",
    "",
    ...instructions,
    "",
    "</details>"
  ].join("\n");
}

export async function renderReleaseNotes(root, manifest) {
  const maintained = join(root, "docs", "releases", manifest.version + ".md");
  const source = (await exists(maintained))
    ? maintained
    : new URL("../.github/RELEASE_TEMPLATE.md", import.meta.url);
  let notes = await readFile(source, "utf8");
  if (!notes.trim() || Buffer.byteLength(notes) > 128 * 1024)
    throw new Error("Release notes must be nonempty and at most 128 KiB");
  const { repository, tag, commit } = manifest.source;
  const repositoryUrl = "https://github.com/" + repository;
  const macNotice =
    manifest.mac?.developerId === true
      ? "已使用 Developer ID 签名，公证状态需另行核实。"
      : manifest.mac?.signing === "self-signed"
        ? "使用 Formicand 自签名发版证书，无 Developer ID 签名，未公证。首次打开按系统提示批准，之后可在 App 内更新。"
        : manifest.mac?.signing === "adhoc"
          ? "使用 ad-hoc 签名，无 Developer ID 签名，未公证。首次打开按系统提示批准。"
          : "本次构建未提供签名记录。";
  const name = releaseFiles(manifest.version).manifest;
  const url = releaseAssetUrl(repository, tag, name);
  const links = [
    `[源码 ${commit.slice(0, 8)}](${repositoryUrl}/tree/${commit})`,
    `[文件清单](${url})`,
    `[清单 SHA-256](${url}.sha256)`
  ];
  const report = manifest.artifacts.find((file) => file.name.endsWith(".signing.json"));
  if (report) links.push(`[macOS 签名记录](${releaseAssetUrl(repository, tag, report.name)})`);
  // Keep generated sections invisible in the Markdown source until the release is assembled.
  notes = notes.replace(/^<!-- (\{\{(?:DOWNLOADS|BUILD_LINKS)\}\}) -->$/gm, "$1");
  // Older version-specific notes have no slot for provenance. Keep their automatic footer.
  if (!notes.includes("{{BUILD_LINKS}}")) notes = notes.trimEnd() + "\n\n---\n\n{{BUILD_LINKS}}";
  const values = {
    VERSION: manifest.version,
    TAG: tag,
    REPOSITORY_URL: repositoryUrl,
    MAC_SIGNING_NOTICE: macNotice,
    DOWNLOADS: downloads(manifest, macNotice),
    BUILD_LINKS: links.join(" · ")
  };
  return notes.trimEnd().replace(/\{\{([A-Z_]+)\}\}/g, (token, key) => values[key] ?? token) + "\n";
}

export async function writeReleaseArtifacts(options = {}) {
  const manifest = await inspectReleaseArtifacts({ ...options, prepareSigningChecksum: true });
  const root = options.root ?? process.cwd();
  const generatedAt = new Date().toISOString();
  const notes = await renderReleaseNotes(root, manifest);
  const files = releaseFiles(manifest.version);
  const path = resolve(root, "release", files.manifest);
  const content = JSON.stringify({ ...manifest, generatedAt }, null, 2) + "\n";
  const signing = manifest.artifacts.find(({ name }) => name.endsWith(".signing.json"));
  if (signing)
    await writeFile(
      resolve(root, "release", signing.name + ".sha256"),
      signing.sha256 + "  " + signing.name + "\n"
    );
  await writeFile(path, content);
  await writeFile(
    path + ".sha256",
    createHash("sha256").update(content).digest("hex") + "  " + files.manifest + "\n"
  );
  await writeFile(resolve(root, "release", files.notes), notes);
  return { ...manifest, generatedAt, manifestPath: path, notesPath: resolve(root, "release", files.notes) };
}

/** Detect artifact replacement or a changed checkout before any remote mutation. */
export async function verifyReleaseArtifacts(options = {}) {
  const current = await inspectReleaseArtifacts(options);
  const root = options.root ?? process.cwd();
  const files = releaseFiles(current.version);
  const path = resolve(root, "release", files.manifest);
  const saved = JSON.parse(await readFile(path, "utf8"));
  const { generatedAt, ...record } = saved;
  if (
    typeof generatedAt !== "string" ||
    !Number.isFinite(Date.parse(generatedAt)) ||
    JSON.stringify(record) !== JSON.stringify(current)
  )
    throw new Error(
      "Release manifest differs from the source or artifacts; regenerate and review the candidate"
    );
  await checkChecksum(resolve(root, "release"), await fingerprint(resolve(root, "release"), files.manifest));
  await regularFile(resolve(root, "release", files.notes));
  return {
    ...current,
    files: [...current.artifacts.map(({ name }) => name), files.manifest, files.manifest + ".sha256"]
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv[2] === "--stage-desktop") {
      console.log("Staged native installer: " + (await stageDesktopInstaller()));
    } else if (process.argv[2] === "--stage-packages") {
      const receipt = await stageCommandPackages();
      if (receipt) console.log("Staged install command packages: " + receipt);
    } else {
      const result = await writeReleaseArtifacts({
        repository: process.env.GITHUB_REPOSITORY,
        requireSigningReport: true
      });
      console.log("Release manifest: " + result.manifestPath + "\nReview draft notes: " + result.notesPath);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
