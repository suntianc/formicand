const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { backendExecutable } = require("./backend-executable.cjs");

const hostName = "com.formicand.browser_handoff";
const extensionOrigins = [
  "chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/",
  "chrome-extension://ehfbjpbijognohneppdfbplkcmceimif/"
];
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

async function publish(file, text, mode) {
  try {
    if ((await fs.readFile(file, "utf8")) === text) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID();
  try {
    await fs.writeFile(temporary, text, { mode, flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Chrome launches this stdio host itself, with the calling extension's origin as argv[1]. */
async function installBrowserHandoff({
  home,
  appRoot,
  executable = process.execPath,
  brands = ["Google/Chrome", "Chromium", "Microsoft Edge"]
}) {
  const support = path.join(home, "Library", "Application Support");
  const root = path.join(support, "Formicand", "BrowserHandoff");
  const launcher = path.join(root, "browser-host");
  const worker = path.join(appRoot, "dist", "src", "kit", "browser", "browser-handoff-host.js");
  await fs.access(worker);
  const runtime = backendExecutable(executable, "darwin", appRoot);
  await publish(
    launcher,
    [
      "#!/bin/sh",
      "export ELECTRON_RUN_AS_NODE=1",
      "exec " + [runtime, worker, path.join(root, "receivers")].map(quote).join(" ") + ' "$@"',
      ""
    ].join("\n"),
    0o700
  );
  const manifest =
    JSON.stringify(
      {
        name: hostName,
        description: "Formicand browser tab handoff",
        path: launcher,
        type: "stdio",
        allowed_origins: extensionOrigins
      },
      null,
      2
    ) + "\n";
  for (const brand of brands)
    await publish(path.join(support, brand, "NativeMessagingHosts", hostName + ".json"), manifest, 0o600);
}
module.exports = { installBrowserHandoff };
