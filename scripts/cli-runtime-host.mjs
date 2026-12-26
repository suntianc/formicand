import { spawn } from "node:child_process";

export async function runCliProcess({
  executable,
  bootstrap,
  args,
  env,
  projectDirectory,
  compactStdoutLine
}) {
  // A resident Main outlives the backend that started it. The backend's pipe
  // is therefore not this process's lifeline: the wrapper keeps Pi's stdin
  // open itself, and relays stdout/stderr while the backend is there, so a
  // backend restart neither ends the Main nor crashes it with a closed pipe.
  const resident = env.FORMICAND_MAIN_RESIDENT === "1";
  // A session is long-lived and mostly idle, so keep its young generation from growing and staying large.
  const prefix = bootstrap ? ["--max-semi-space-size=2", bootstrap] : [];
  const child = spawn(process.execPath, [...prefix, executable, ...args], {
    cwd: projectDirectory,
    windowsHide: true,
    env,
    stdio: resident
      ? ["pipe", "pipe", "pipe"]
      : compactStdoutLine
        ? ["inherit", "pipe", "inherit"]
        : "inherit"
  });
  // The wrapper and Pi share one process group, so this pipe never depends on
  // the backend: it only lets the wrapper decide what reaches the durable log.
  const relayed = !resident && compactStdoutLine ? relayCompacted(child, compactStdoutLine) : undefined;
  const stop = () => child.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (resident) relayResident(child);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    }).then(async (code) => {
      await relayed;
      return code;
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/**
 * Write the child's stdout through `compact`, one complete line at a time.
 *
 * Settles once everything the child wrote is in this process's stdout, so the
 * wrapper's exit code never precedes the last line of the log.
 */
async function relayCompacted(child, compact) {
  let pending = "";
  const emit = (text) =>
    text
      ? new Promise((resolve, reject) =>
          process.stdout.write(text, (error) => (error ? reject(error) : resolve()))
        )
      : undefined;
  const kept = (lines) =>
    lines
      .map(compact)
      .filter((line) => line !== undefined)
      .map((line) => `${line}\n`)
      .join("");
  child.stdout.setEncoding("utf8");
  for await (const chunk of child.stdout) {
    // Only the new text is searched for a line end, so a long line (an
    // agent_end with a whole transcript) costs no more than its length.
    const end = chunk.lastIndexOf("\n") + 1;
    if (!end) {
      pending += chunk;
      continue;
    }
    const lines = (pending + chunk.slice(0, end)).split("\n");
    lines.pop();
    pending = chunk.slice(end);
    await emit(kept(lines));
  }
  // A last line without a newline is what a killed child leaves; keep it as it is.
  await emit(pending ? (kept([pending]) || "").replace(/\n$/, "") : "");
}

/**
 * Keep a resident child's channels alive without the backend.
 *
 * The child owns its stdin through this wrapper, so it stays available between
 * turns. Output is relayed while a backend is reading; when that pipe is gone
 * the relay discards instead of letting a failed write end the Main.
 */
function relayResident(child) {
  let discarded = false;
  const discard = () => {
    discarded = true;
  };
  // The backend going away makes the inherited pipe unwritable. That is the
  // expected restart case, not a reason to end the process.
  process.stdout.on("error", discard);
  process.stderr.on("error", discard);
  child.stdin?.on("error", () => {
    /* stdin only keeps Pi available; stop() ends the process */
  });
  for (const [source, target] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr]
  ]) {
    source?.on("data", (chunk) => {
      if (discarded) return;
      target.write(chunk, (error) => {
        // The backend that was reading this pipe is gone; keep the Main alive.
        if (error) discarded = true;
      });
    });
  }
}
