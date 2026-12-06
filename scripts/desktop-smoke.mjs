const args = process.argv.slice(2);
if (args[0] === "--resident-backend") {
  if (args.length !== 2) throw new Error("Use --resident-backend <record file>");
  const { leaveResidentBackend } = await import("./packaged-smoke.mjs");
  await leaveResidentBackend(args[1]);
  // The resident backend inherits the pipes Playwright opened to the desktop, so they
  // never close and would keep this process alive.
  process.exit(0);
} else if (process.platform === "darwin" && !args.includes("--basic")) {
  // The extended Mac acceptance suite additionally exercises the Dock, signing and Computer Use.
  await import("./desktop-smoke-mac.mjs");
} else {
  if (args.some((arg) => arg !== "--basic"))
    throw new Error("Use --basic for the native directory-package smoke");
  const { runPackagedSmoke } = await import("./packaged-smoke.mjs");
  await runPackagedSmoke();
}
