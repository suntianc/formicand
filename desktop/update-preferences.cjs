const path = require("node:path");
const fs = require("node:fs/promises");

// A release version or a source commit; nothing else is stored or compared.
const targetPattern = /^[0-9A-Za-z.+-]{1,100}$/;

function normalize(raw) {
  return {
    autoCheck: typeof raw?.autoCheck === "boolean" ? raw.autoCheck : true,
    autoDownload: typeof raw?.autoDownload === "boolean" ? raw.autoDownload : true,
    skipped: typeof raw?.skipped === "string" && targetPattern.test(raw.skipped) ? raw.skipped : undefined
  };
}

function validate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length)
    throw new Error("更新设置格式不正确。");
  const patch = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "autoCheck" || key === "autoDownload") {
      if (typeof value !== "boolean") throw new Error("更新设置格式不正确。");
      patch[key] = value;
    } else if (key === "skipped") {
      if (value !== null && (typeof value !== "string" || !targetPattern.test(value)))
        throw new Error("要跳过的版本格式不正确。");
      patch.skipped = value ?? undefined;
    } else throw new Error("更新设置不接受这个字段。");
  }
  return patch;
}

/** The update choices made in the app: automatic checks and downloads, and the one release skipped. */
async function loadUpdatePreferences(userData) {
  const file = path.join(userData, "updates", "preferences.json");
  let value;
  try {
    value = normalize(JSON.parse(await fs.readFile(file, "utf8")));
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    if (error instanceof SyntaxError) console.warn("Formicand 更新设置无法读取，改用默认设置");
    value = normalize(undefined);
  }
  // Saves run one after another, so a quick second toggle neither loses the first nor races its rename.
  let queue = Promise.resolve();
  async function write(input) {
    const next = { ...value, ...validate(input) };
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(
      temporary,
      JSON.stringify({
        autoCheck: next.autoCheck,
        autoDownload: next.autoDownload,
        ...(next.skipped ? { skipped: next.skipped } : {})
      }),
      { mode: 0o600 }
    );
    await fs.rename(temporary, file);
    value = next;
    return { ...value };
  }
  return {
    view: () => ({ ...value }),
    save(input) {
      const saved = queue.then(() => write(input));
      queue = saved.then(
        () => undefined,
        () => undefined
      );
      return saved;
    }
  };
}

module.exports = { loadUpdatePreferences };
