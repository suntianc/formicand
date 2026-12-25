import { ui } from "../ui/language.js";
import { PROGRAMS, programSources } from "./model-sources.js";

/** One cache per connected backend. The existing event stream tells open views when to read again. */
export function createProgramCatalog({ api, identity, showToast }) {
  let backend;
  let revision = 0;
  let sources;
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function current() {
    if (backend !== identity()) {
      backend = identity();
      revision++;
      sources = undefined;
    }
    sources ??= programSources(
      Object.keys(PROGRAMS).map((program) => ({ program, status: "unknown", refreshing: true }))
    );
    return sources;
  }

  async function read(program) {
    current();
    const seq = ++revision;
    if (program) {
      sources = sources.map((item) => (item.program === program ? { ...item, refreshing: true } : item));
      notify();
    }
    try {
      const data = program
        ? await api("/api/local-programs/refresh", { method: "POST", json: { program } })
        : await api("/api/local-programs");
      if (seq !== revision || backend !== identity()) return;
      sources = programSources(data.programs).map((source) => {
        // Some snapshots contain only the new probe's progress. Keep the last
        // completed reading until the new one settles, including its sign-in action.
        if (!source.refreshing || source.status !== "unknown") return source;
        const previous = sources.find((item) => item.key === source.key);
        return previous ? { ...previous, refreshing: true } : source;
      });
    } catch (error) {
      if (seq !== revision || backend !== identity()) return;
      sources = sources.map((source) => ({
        ...source,
        refreshing: false,
        status: source.status === "unknown" ? "error" : source.status
      }));
      showToast(error.message || ui("本机程序检测失败"));
    }
    notify();
  }

  async function login(program) {
    const id = identity();
    try {
      const result = await api("/api/local-programs/login", { method: "POST", json: { program } });
      if (!result.opened && id === identity()) showToast(ui("无法打开终端"));
    } catch (error) {
      if (id === identity()) showToast(error.message || ui("无法打开终端"));
    }
  }

  return {
    current,
    login,
    refresh: read,
    watch(notify) {
      listeners.add(notify);
      void read();
      return () => listeners.delete(notify);
    },
    changed() {
      if (listeners.size) void read();
    }
  };
}
