import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { encode } from "uqr";
import { loadIdentity, IDENTITY_KEY } from "../dist/agent/identity.js";
import { PairingCodes } from "../dist/agent/pairing.js";
import { terminalQr } from "../dist/agent/qr.js";
import { openSecretStore } from "../dist/agent/secrets.js";
import { tailscaleName } from "../dist/agent/tailscale.js";
import { parsePairingCode } from "../dist/src/kit/link/pairing-code.js";

const cli = resolve("dist/agent/cli.js");
const unix = process.platform !== "win32";
// A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
const shortRoot = () => mkdtemp(unix ? "/tmp/fa-" : join(tmpdir(), "fa-"));

async function withRoot(run) {
  const root = await shortRoot();
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A tailscale command that answers `status --json` with this state. */
async function fakeTailscale(directory, status) {
  const file = join(directory, "tailscale");
  await writeFile(file, `#!/bin/sh\n/bin/cat <<'JSON'\n${JSON.stringify(status)}\nJSON\n`);
  await chmod(file, 0o755);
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

async function pairCode(env) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
  const code = new URL(stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0]);
  return { stdout, code };
}

test(
  "pair hands out a code with the Agent's key, a fresh token and, without a tailnet IPv4 address, the tailnet name",
  { skip: !unix },
  async () => {
    await withRoot(async (root) => {
      await fakeTailscale(root, { BackendState: "Running", Self: { DNSName: "box.example.ts.net." } });
      const home = join(root, "home");
      const env = {
        ...process.env,
        PATH: root,
        FORMICAND_AGENT_HOME: home,
        FORMICAND_AGENT_SECRET_STORE: "file"
      };
      await assert.rejects(promisify(execFile)(process.execPath, [cli, "pair"], { env }), /没有运行/);

      let service = await startService(env);
      try {
        const first = await pairCode(env);
        assert.equal(first.code.searchParams.get("v"), "1");
        assert.equal(first.code.searchParams.get("h"), "box.example.ts.net");
        assert.equal(Buffer.from(first.code.searchParams.get("k"), "base64url").length, 32);
        assert.match(first.code.searchParams.get("t"), /^[\w-]{22}$/);
        assert.match(first.stdout, /本机指纹：[0-9a-f]{4}(?:-[0-9a-f]{4}){3}\n地址：box\.example\.ts\.net\n/);
        // Piped output carries no terminal drawing.
        assert.ok(!first.stdout.includes("\u001b["), first.stdout);
        assert.equal((await stat(join(home, "secrets", IDENTITY_KEY))).mode & 0o777, 0o600);

        // The pairing window gets the same offer with the QR code drawn as SVG, in a reply of fixed length.
        const raw = await new Promise((resolve, reject) => {
          const outgoing = request(
            { socketPath: join(home, "agent.sock"), path: "/pairing", method: "POST" },
            (response) => {
              let body = "";
              response.setEncoding("utf8").on("data", (chunk) => (body += chunk));
              response.on("end", () => resolve({ headers: response.headers, body }));
            }
          );
          outgoing.once("error", reject);
          outgoing.end();
        });
        assert.equal(raw.headers["content-length"], String(Buffer.byteLength(raw.body)));
        assert.equal(raw.headers["transfer-encoding"], undefined);
        const offer = JSON.parse(raw.body);
        assert.match(offer.qrSvg, /^<svg[\s\S]*<\/svg>$/);
        assert.equal(new URL(offer.code).searchParams.get("k"), first.code.searchParams.get("k"));

        const second = await pairCode(env);
        assert.equal(second.code.searchParams.get("k"), first.code.searchParams.get("k"));
        assert.notEqual(second.code.searchParams.get("t"), first.code.searchParams.get("t"));

        service.child.kill("SIGTERM");
        assert.equal(await service.exited, 0);
        service = await startService(env);
        const restarted = await pairCode(env);
        assert.equal(restarted.code.searchParams.get("k"), first.code.searchParams.get("k"));
      } finally {
        service.child.kill("SIGKILL");
      }
    });
  }
);

test("without a connected Tailscale the code leaves the name out and says why", { skip: !unix }, async () => {
  await withRoot(async (root) => {
    const env = { PATH: root };
    assert.deepEqual(await tailscaleName({ platform: "linux", env }), {
      missing: "没有找到 Tailscale",
      installed: false
    });
    await fakeTailscale(root, { BackendState: "NeedsLogin", Self: { DNSName: "" } });
    assert.deepEqual(await tailscaleName({ platform: "linux", env }), {
      missing: "Tailscale 没有连上（NeedsLogin）",
      installed: true
    });
    await fakeTailscale(root, { BackendState: "Running", Self: { DNSName: "box.example.ts.net." } });
    assert.deepEqual(await tailscaleName({ platform: "linux", env }), {
      name: "box.example.ts.net",
      addresses: []
    });
    await fakeTailscale(root, {
      BackendState: "Running",
      Self: { DNSName: "box.example.ts.net.", TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1", 7] }
    });
    assert.deepEqual(await tailscaleName({ platform: "linux", env }), {
      name: "box.example.ts.net",
      addresses: ["100.101.102.103", "fd7a:115c:a1e0::1"]
    });

    // The Mac App's command answers as the CLI only when asked to; otherwise it prints a sentence.
    await writeFile(
      join(root, "tailscale"),
      `#!/bin/sh\n[ "$TAILSCALE_BE_CLI" = 1 ] || { echo "The Tailscale GUI failed to start"; exit 0; }\n/bin/cat <<'JSON'\n${JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.example.ts.net." } })}\nJSON\n`
    );
    assert.deepEqual(await tailscaleName({ platform: "linux", env }), {
      name: "box.example.ts.net",
      addresses: []
    });
    await writeFile(join(root, "tailscale"), `#!/bin/sh\necho "The Tailscale GUI failed to start"\n`);
    assert.deepEqual(await tailscaleName({ platform: "linux", env }), {
      missing: "Tailscale 没有回应：The Tailscale GUI failed to start",
      installed: true
    });

    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const offer = new PairingCodes().issue(
      await loadIdentity(store),
      { missing: "没有找到 Tailscale", installed: false },
      undefined
    );
    assert.equal(new URL(offer.code).searchParams.has("h"), false);
    // An Agent that could not listen leaves the port out too.
    assert.equal(new URL(offer.code).searchParams.has("p"), false);
  });
});

test("a pairing token is good once, within its minutes, and only while it is the latest", async () => {
  await withRoot(async (root) => {
    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const identity = await loadIdentity(store);
    const host = { name: "box.example.ts.net", addresses: [] };
    const codes = new PairingCodes();
    const now = Date.parse("2026-12-06T10:00:00Z");
    const token = (offer) => new URL(offer.code).searchParams.get("t");

    const first = codes.issue(identity, host, 47821, now);
    assert.equal(first.expiresAt, "2026-12-06T10:05:00.000Z");
    assert.equal(new URL(first.code).searchParams.get("p"), "47821");
    assert.equal(codes.accept("wrong", now), false);
    assert.equal(codes.accept(token(first), now + 1000), true);
    assert.equal(codes.accept(token(first), now + 2000), false);

    const stale = codes.issue(identity, host, 47821, now);
    const latest = codes.issue(identity, host, 47821, now);
    assert.equal(codes.accept(token(stale), now), false);
    assert.equal(codes.accept(token(latest), now + 5 * 60_000), false);
  });
});

test("a code carries the tailnet IPv4 address, which every client resolves, before the name", async () => {
  await withRoot(async (root) => {
    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const identity = await loadIdentity(store);
    const codes = new PairingCodes();
    const offer = codes.issue(
      identity,
      { name: "box.example.ts.net", addresses: ["fd7a:115c:a1e0::1", "100.101.102.103"] },
      47821
    );
    assert.equal(new URL(offer.code).searchParams.get("h"), "100.101.102.103");
    assert.equal(offer.address, "100.101.102.103");
    assert.equal(parsePairingCode(offer.code).host, "100.101.102.103");
    const named = codes.issue(
      identity,
      { name: "box.example.ts.net", addresses: ["fd7a:115c:a1e0::1"] },
      47821
    );
    assert.equal(new URL(named.code).searchParams.get("h"), "box.example.ts.net");
    const none = codes.issue(identity, { missing: "没有找到 Tailscale", installed: false }, 47821);
    assert.equal(new URL(none.code).searchParams.get("h"), null);
    assert.equal(none.address, undefined);
  });
});

test("the identity key is made once and refused when it is not X25519", async () => {
  await withRoot(async (root) => {
    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const made = await loadIdentity(store);
    const loaded = await loadIdentity(store);
    assert.equal(loaded.publicKey, made.publicKey);
    assert.equal(loaded.fingerprint, made.fingerprint);
    const { privateKey } = generateKeyPairSync("ed25519");
    await store.set(IDENTITY_KEY, privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"));
    await assert.rejects(loadIdentity(store), /不是 X25519/);
  });
});

test("the terminal QR code draws exactly the encoded modules, black on white", () => {
  const text =
    "formicand-agent://pair?v=1&k=" + "A".repeat(43) + "&t=" + "b".repeat(22) + "&h=box.example.ts.net";
  const lines = terminalQr(text).split("\n");
  for (const line of lines) assert.match(line, /^\u001b\[30;107m[ ▀▄█]+\u001b\[0m$/);
  const drawn = [];
  for (const line of lines) {
    const cells = Array.from(line.replace(/\u001b\[[0-9;]*m/g, ""));
    drawn.push(cells.map((cell) => cell === "█" || cell === "▀"));
    drawn.push(cells.map((cell) => cell === "█" || cell === "▄"));
  }
  const { data } = encode(text, { ecc: "L", border: 2 });
  // An odd count of rows leaves the last half line blank.
  assert.deepEqual(drawn.slice(0, data.length), data);
  assert.ok(drawn.slice(data.length).every((row) => row.every((dark) => !dark)));
});
