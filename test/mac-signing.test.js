import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  macPackagingArguments,
  macPackagingEnvironment,
  pinnedReleaseCertificate,
  signWithReleaseCertificate,
  verifyMacApplication
} from "../scripts/mac-signing.mjs";

const version = "0.1.2-beta.1";
const noAudio = "<plist><dict></dict></plist>";

async function fixture(t, changes = {}) {
  const directory = await mkdtemp(join(tmpdir(), "formicand-mac-signing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const appPath = join(directory, "Formicand.app");
  const packaged = join(appPath, "Contents/Resources/app/package.json");
  await mkdir(join(appPath, "Contents/Resources/app"), { recursive: true });
  await writeFile(packaged, JSON.stringify({ version: changes.packageVersion || version }));
  const info = {
    CFBundleIdentifier: "io.github.suntianc.formicand",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: "14.0",
    ...changes.info
  };
  const calls = [];
  const mode = changes.mode || "adhoc";
  const commandRunner = async (command, args) => {
    calls.push({ command, args });
    const target = args.at(-1);
    if (args.includes("--verify")) {
      if (changes.invalidSignature) throw new Error("Fixture signature verification failed");
      return {};
    }
    if (command === "/usr/bin/plutil") return { stdout: JSON.stringify(info) };
    if (args.includes("--requirements"))
      return {
        stdout:
          changes.requirement ??
          `designated => identifier "io.github.suntianc.formicand" and certificate leaf = H"${"e".repeat(40)}"`
      };
    if (args.includes("--entitlements")) {
      return { stdout: changes.audio === undefined ? noAudio : changes.audio };
    }
    return {
      stderr: [
        `Identifier=${changes.identifier || "io.github.suntianc.formicand"}`,
        `CodeDirectory flags=0x10002(${changes.runtime === false ? "adhoc" : "adhoc,runtime"})`,
        changes.authority ||
          {
            "developer-id": "Authority=Developer ID Application: Fixture Team",
            "self-signed": "Authority=Formicand Release"
          }[mode] ||
          "Signature=adhoc",
        `TeamIdentifier=${changes.team === undefined ? "FIXTURETEAM" : changes.team}`,
        `CDHash=${changes.cdHash === undefined ? "a".repeat(40) : changes.cdHash}`
      ].join("\n")
    };
  };
  return { appPath, version, mode, commandRunner, calls };
}

test("ad-hoc packaging disables certificate discovery/import and notarization without changing caller env", () => {
  const source = {
    PATH: "/fixture/bin",
    CSC_NAME: " ",
    CSC_LINK: "fixture certificate path",
    CSC_KEY_PASSWORD: "fixture placeholder",
    CSC_KEYCHAIN: "fixture keychain",
    APPLE_ID: "fixture account",
    APPLE_API_KEY: "fixture key path"
  };
  const original = { ...source };
  const { mode, env } = macPackagingEnvironment(source);
  assert.equal(mode, "adhoc");
  assert.deepEqual(env, { PATH: "/fixture/bin", CSC_NAME: "", CSC_IDENTITY_AUTO_DISCOVERY: "false" });
  assert.deepEqual(source, original);
  const args = macPackagingArguments("/fixture/root", mode);
  assert.ok(args.includes("--config.mac.identity=-"));
  assert.ok(args.includes("--config.mac.notarize=false"));
  assert.deepEqual(args.slice(args.indexOf("--publish"), args.indexOf("--publish") + 2), [
    "--publish",
    "never"
  ]);
});

test("macOS test identities are independent of how the bundle is signed", async (t) => {
  const identifier = "io.github.suntianc.formicand.test";
  for (const mode of ["adhoc", "self-signed", "developer-id"]) {
    const args = macPackagingArguments("/fixture/root", mode, { testBuild: true });
    assert.ok(args.includes(`--config.appId=${identifier}`));
    assert.ok(args.includes("--config.mac.extendInfo.CFBundleDisplayName=Formicand Test"));
    assert.ok(!macPackagingArguments("/fixture/root", mode).some((arg) => arg.includes("--config.appId=")));
  }
  const local = await fixture(t, { identifier, info: { CFBundleIdentifier: identifier } });
  const report = await verifyMacApplication({ ...local, testBuild: true });
  assert.equal(report.parent.identifier, identifier);
  await assert.rejects(verifyMacApplication(local), /signature identifier/);
  await assert.rejects(
    verifyMacApplication({ ...(await fixture(t)), testBuild: true }),
    /signature identifier/
  );
});

test("an explicit Developer ID name preserves its configured credentials and adds no ad-hoc override", () => {
  const source = { CSC_NAME: "Fixture Team", CSC_LINK: "fixture certificate", APPLE_ID: "fixture account" };
  const { mode, env } = macPackagingEnvironment(source);
  assert.equal(mode, "developer-id");
  assert.deepEqual(env, source);
  const args = macPackagingArguments("/fixture/root", mode);
  assert.equal(
    args.some((arg) => arg.includes("identity=") || arg.includes("notarize=")),
    false
  );
  assert.throws(() => macPackagingArguments("/fixture/root", "unknown"), /Unknown/);
});

test("a release certificate signs the unsigned build once with hardened runtime", async () => {
  const source = {
    PATH: "/fixture/bin",
    CSC_LINK: "fixture certificate path",
    FORMICAND_MAC_SIGNING_IDENTITY: " Formicand Release ",
    FORMICAND_MAC_SIGNING_KEYCHAIN: "/fixture/signing.keychain-db"
  };
  const packaging = macPackagingEnvironment(source);
  assert.equal(packaging.mode, "self-signed");
  assert.equal(packaging.identity, "Formicand Release");
  assert.equal(packaging.keychain, "/fixture/signing.keychain-db");
  assert.equal("CSC_LINK" in packaging.env, false);
  assert.ok(!macPackagingArguments("/fixture/root", packaging.mode).includes("--config.mac.identity=-"));
  assert.equal(macPackagingEnvironment({ ...source, CSC_NAME: "Fixture Team" }).mode, "developer-id");

  let signed;
  await signWithReleaseCertificate({
    appPath: "/fixture/Formicand.app",
    identity: packaging.identity,
    keychain: packaging.keychain,
    entitlements: "/fixture/entitlements.plist",
    sign: async (options) => (signed = options)
  });
  assert.equal(signed.identity, "Formicand Release");
  assert.equal(signed.identityValidation, false);
  assert.equal(signed.keychain, "/fixture/signing.keychain-db");
  assert.deepEqual(signed.optionsForFile("/fixture/Formicand.app/Contents/Frameworks/x"), {
    entitlements: "/fixture/entitlements.plist",
    hardenedRuntime: true,
    timestamp: "none"
  });
});

test("Developer ID uses the standard nested code selection and timestamp", async () => {
  let signed;
  await signWithReleaseCertificate({
    identity: "Developer ID Application: Fixture",
    appPath: "/fixture/Queen.app",
    entitlements: "fixture.plist",
    developerId: true,
    sign: async (options) => {
      signed = options;
    }
  });
  assert.equal(signed.ignore, undefined);
  assert.deepEqual(signed.optionsForFile(), { entitlements: "fixture.plist", hardenedRuntime: true });
});

test("fixed signing visits nested apps and Mach-O files once, leaving ordinary resources sealed in their bundle", async (t) => {
  const { appPath } = await fixture(t);
  let ignore;
  await signWithReleaseCertificate({
    appPath,
    identity: "Fixture",
    sign: async (options) => {
      ignore = options.ignore;
    }
  });
  const nested = join(appPath, "Contents/Helper.app");
  await mkdir(nested);
  assert.equal(ignore(nested), false);
  assert.equal(ignore(appPath), false);
  for (const magic of [
    "feedface",
    "cefaedfe",
    "feedfacf",
    "cffaedfe",
    "cafebabe",
    "bebafeca",
    "cafebabf",
    "bfbafeca",
    "abcdef00",
    "00"
  ]) {
    const binary = join(nested, magic);
    await writeFile(binary, Buffer.from(magic, "hex"));
    assert.equal(ignore(binary), magic.startsWith("ab") || magic === "00");
    assert.equal(ignore(binary), true);
  }
  if (process.platform !== "win32") {
    const alias = join(appPath, "Current");
    await symlink(nested, alias);
    assert.equal(ignore(join(alias, "cffaedfe")), true);
    const escape = join(appPath, "Outside");
    await symlink("..", escape);
    assert.throws(() => ignore(escape), /outside application/);
  }
});

test("a release-certificate report records the certificate its designated requirement names", async (t) => {
  const report = await verifyMacApplication(await fixture(t, { mode: "self-signed", team: "not set" }));
  assert.equal(report.mode, "self-signed");
  assert.equal(report.developerId, false);
  assert.equal(report.notarized, false);
  assert.equal(report.parent.certificate, "e".repeat(40));
  await assert.rejects(
    verifyMacApplication(
      await fixture(t, { mode: "self-signed", requirement: 'designated => cdhash H"' + "f".repeat(40) + '"' })
    ),
    /must use self-signed/
  );
  await assert.rejects(
    verifyMacApplication(await fixture(t, { mode: "self-signed", authority: "Signature=adhoc" })),
    /must use self-signed/
  );
});

test("ad-hoc report binds the parent signature and actual beta package version without audio entitlement", async (t) => {
  const f = await fixture(t);
  const report = await verifyMacApplication(f);
  assert.equal(report.mode, "adhoc");
  assert.equal(report.developerId, false);
  assert.equal(report.notarized, false);
  assert.equal(report.version, version);
  assert.equal(report.bundleVersion, version);
  assert.equal(report.minimumSystemVersion, "14.0");
  assert.equal(report.strictVerified, true);
  assert.equal(report.parent.identifier, "io.github.suntianc.formicand");
  assert.equal(report.parent.audioInput, false);
  assert.equal("speechHelper" in report, false);
  assert.deepEqual(f.calls[0], {
    command: "/usr/bin/codesign",
    args: ["--verify", "--deep", "--strict", f.appPath]
  });
  assert.equal(
    f.calls.some((call) => call.args.includes("--sign")),
    false,
    "verification never signs"
  );
});

test("Developer ID verification requires a valid team and cannot accept ad-hoc", async (t) => {
  const report = await verifyMacApplication(await fixture(t, { mode: "developer-id" }));
  assert.equal(report.developerId, true);
  assert.equal(report.notarized, null, "certificate verification does not prove notarization");
  await assert.rejects(
    verifyMacApplication(await fixture(t, { mode: "developer-id", authority: "Signature=adhoc" })),
    /must use developer-id/
  );
  await assert.rejects(
    verifyMacApplication(await fixture(t, { mode: "developer-id", team: "not set" })),
    /Developer ID team/
  );
  await assert.rejects(
    verifyMacApplication(await fixture(t, { authority: "Authority=Apple Development: Fixture" })),
    /must use adhoc/
  );
});

test("signature or metadata failures stop a candidate before it can become a DMG", async (t) => {
  for (const changes of [
    { invalidSignature: true },
    { identifier: "org.other.app" },
    { runtime: false },
    { audio: "<key>com.apple.security.device.audio-input</key><true/>" },
    { cdHash: "" },
    { info: { CFBundleShortVersionString: "0.1.2" } },
    { packageVersion: "0.1.1" },
    { info: { LSMinimumSystemVersion: "12.0" } },
    { info: { NSSpeechRecognitionUsageDescription: "Fixture speech purpose" } },
    { info: { NSMicrophoneUsageDescription: "Fixture microphone purpose" } }
  ])
    await assert.rejects(verifyMacApplication(await fixture(t, changes)));
});

test("modern codesign dictionary output rejects audio-input authorization", async (t) => {
  const f = await fixture(t, {
    audio: "[Dict]\n\t[Key] com.apple.security.device.audio-input\n\t[Value]\n\t\t[Bool] true\n"
  });
  await assert.rejects(verifyMacApplication(f), /audio-input/);
});

test("the pinned release certificate is a lowercase SHA-1 or explicitly absent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-mac-pin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  const pin = (sha1) =>
    writeFile(join(root, "scripts/mac-release-certificate.json"), JSON.stringify({ sha1 }));
  await pin(null);
  assert.equal(await pinnedReleaseCertificate(root), undefined);
  await pin("a".repeat(40));
  assert.equal(await pinnedReleaseCertificate(root), "a".repeat(40));
  for (const invalid of ["A".repeat(40), "a".repeat(39), 1]) {
    await pin(invalid);
    await assert.rejects(pinnedReleaseCertificate(root), /lowercase SHA-1/);
  }
});
