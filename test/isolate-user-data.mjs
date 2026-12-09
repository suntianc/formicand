import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Loaded before each test worker: changing defaults must never read or write a real user's home.
// FORMICAND_PYTHON (the explicit interpreter for document fixtures) and FORMICAND_TEST_ENGINES (which storage
// engines run) choose how tests run; neither is user data.
const home = mkdtempSync(join(tmpdir(), "formicand-test-home-"));
for (const key of Object.keys(process.env))
  if (
    /^(?:FORMICAND_|FORMICAND_|PI_)/.test(key) &&
    !["FORMICAND_TEST_CLI_ENTRY", "FORMICAND_PYTHON", "FORMICAND_TEST_ENGINES"].includes(key)
  )
    delete process.env[key];
// The person's own home stays out of reach too (skills under ~/.agents, git's global config). Caches that
// only hold downloads keep their real place, so browsers and packages are not fetched again.
const realHome = homedir();
process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(
  realHome,
  process.platform === "darwin"
    ? "Library/Caches/ms-playwright"
    : process.platform === "win32"
      ? "AppData/Local/ms-playwright"
      : ".cache/ms-playwright"
);
process.env.npm_config_cache ||= join(
  realHome,
  process.platform === "win32" ? "AppData/Local/npm-cache" : ".npm"
);
const user = join(home, "user");
mkdirSync(user);
process.env.HOME = user;
process.env.USERPROFILE = user;
delete process.env.XDG_CONFIG_HOME;
delete process.env.GIT_CONFIG_GLOBAL;
writeFileSync(
  join(user, ".gitconfig"),
  "[user]\n\tname = Formicand Test\n\temail = test@formicand.invalid\n[init]\n\tdefaultBranch = main\n"
);
process.env.FORMICAND_HOME = home;
process.env.FORMICAND_CONFIG = join(home, "config.json");
// Agent services started by tests take any free port, never the one a real personal Agent listens on.
process.env.FORMICAND_AGENT_LINK_PORT = "0";
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
writeFileSync(process.env.FORMICAND_CONFIG, "{}\n", { mode: 0o600 });
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
