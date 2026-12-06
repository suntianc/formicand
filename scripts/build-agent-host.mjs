import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

// The personal Agent's native host: the macOS keychain or Windows data
// protection for its secrets. Linux has none; it uses secret-tool or files.
const directory = "dist/agent/native";

const exists = (path) =>
  access(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  );

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Rebuild only when the sources or the signing change. Without a team ID the
 * keychain trusts the exact code it saw, so the same sources must give the
 * same program: the compiler writes the output name into it, which therefore
 * never varies.
 */
async function buildOnce(output, inputs, build) {
  const digest = createHash("sha256");
  for (const input of inputs) digest.update(typeof input === "string" ? input : await readFile(input.file));
  const hash = digest.digest("hex");
  if ((await exists(output)) && (await readOptional(`${output}.sha256`)) === hash) return;
  const staging = join(directory, ".staging");
  const staged = join(staging, basename(output));
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    build(staged);
    await rename(staged, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await writeFile(`${output}.sha256`, hash);
}

/**
 * A local code-signing certificate (FORMICAND_DEV_SIGNING_IDENTITY, default
 * "Formicand Local") keeps the keychain's trust across rebuilds; an ad hoc
 * signature makes the keychain ask again after every change.
 */
function macSigningIdentity() {
  const name = process.env.FORMICAND_DEV_SIGNING_IDENTITY || "Formicand Local";
  const identities = execFileSync("/usr/bin/security", ["find-identity", "-p", "codesigning"], {
    encoding: "utf8"
  });
  return identities.includes(`"${name}"`) ? name : "-";
}

if (process.platform === "darwin") {
  const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`;
  const source = "agent/native/macos-host.swift";
  const signing = macSigningIdentity();
  await buildOnce(join(directory, "formicand-agent-host"), [target, signing, { file: source }], (output) => {
    execFileSync(
      "/usr/bin/xcrun",
      ["swiftc", "-target", target, "-parse-as-library", "-O", source, "-o", output],
      {
        stdio: "inherit"
      }
    );
    execFileSync(
      "/usr/bin/codesign",
      ["--force", "--sign", signing, "--identifier", "io.github.suntianc.formicand.agent", output],
      { stdio: "inherit" }
    );
  });
} else if (process.platform === "win32") {
  const source = "agent/native/windows-host.cs";
  const compiler = join(
    process.env.WINDIR ?? "C:\\Windows",
    "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"
  );
  await buildOnce(join(directory, "formicand-agent-host.exe"), [{ file: source }], (output) => {
    execFileSync(
      compiler,
      ["/nologo", "/target:exe", "/optimize+", `/out:${output}`, "/reference:System.Security.dll", source],
      { stdio: "inherit" }
    );
  });
}
