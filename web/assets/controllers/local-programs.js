import { ui } from "../ui/language.js";
import { PROGRAMS, programSources } from "./model-sources.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

const initial = () =>
  Object.keys(PROGRAMS).map((program) => ({
    program,
    status: "unknown",
    refreshing: true,
    models: []
  }));

// The settings endpoint replaces one program's overrides. Do not turn materialized
// defaults into permanent overrides when changing a different field.
function overrides(settings) {
  const result = { ...settings };
  if (result.enabled === true) delete result.enabled;
  if (result.inheritUserConfig === true) delete result.inheritUserConfig;
  if (result.formicandEntrypoint === false) delete result.formicandEntrypoint;
  if (result.runPermission === "auto") delete result.runPermission;
  if (!result.hiddenModels?.length) delete result.hiddenModels;
  if (!Object.keys(result.modelEfforts ?? {}).length) delete result.modelEfforts;
  return result;
}

/** One cache per connected backend. Settings also need the disabled programs and hidden models. */
export function createProgramCatalog({ api, identity, showToast }) {
  let backend;
  let revision = 0;
  let reports;
  // Keep display names only, so a saved binding is recognizable after sign-out
  // or removal. Availability, levels and usage always come from the new report.
  const labels = new Map();
  let sources;
  let writes;
  let reread = false;
  let resetTimer;
  const resetChecks = new Map();
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function followBackend() {
    if (!reports || backend !== identity()) {
      clearTimeout(resetTimer);
      resetChecks.clear();
      backend = identity();
      revision++;
      writes = [];
      reread = false;
      labels.clear();
      reports = initial();
      sources = programSources(reports);
    }
  }

  // The connected computer owns the clock. Allow one second of slack, then
  // at most two retries per deadline, even when several models share it.
  function scheduleReset(serverTime) {
    clearTimeout(resetTimer);
    if (!listeners.size) return;
    const now = Number.isFinite(serverTime) ? serverTime : Date.now();
    const deadlines = new Set();
    let next = Infinity;
    for (const { models } of reports) {
      for (const { exhaustedLimit } of models) {
        if (!exhaustedLimit?.resetsAt) continue;
        const reset = Date.parse(exhaustedLimit.resetsAt);
        if (!Number.isFinite(reset)) continue;
        deadlines.add(reset);
        if ((resetChecks.get(reset) ?? 0) < 3) next = Math.min(next, reset);
      }
    }
    for (const reset of resetChecks.keys()) if (!deadlines.has(reset)) resetChecks.delete(reset);
    if (!Number.isFinite(next)) return;
    const checks = resetChecks.get(next) ?? 0;
    const delay = checks ? 2000 : Math.max(0, next - now) + 1000;
    resetTimer = setTimeout(
      () => {
        if (delay <= MAX_TIMEOUT_MS) resetChecks.set(next, checks + 1);
        changed();
      },
      Math.min(delay, MAX_TIMEOUT_MS)
    );
  }

  function accept(next, serverTime) {
    const retained = new Set();
    reports = next.map((item) => {
      // A real status response must confirm the account before its models,
      // subscription and limits can be offered, even if an old list is present.
      if (item.status === "ready" && item.loggedIn === true && Array.isArray(item.models)) {
        if (item.program === "claude") {
          const models = item.models.map((model) =>
            model.id === "default" && model.name === "Default (recommended)"
              ? { ...model, name: ui("默认（推荐）") }
              : model
          );
          item = { ...item, models };
        }
        for (const { profileId, name } of item.models) {
          if (!profileId || !name) continue;
          labels.delete(profileId);
          labels.set(profileId, name);
          if (labels.size > 512) labels.delete(labels.keys().next().value);
        }
        return item;
      }
      const waiting = item.status === "unknown" && item.refreshing === true;
      const invalid = item.status === "ready" || (item.status === "unknown" && !waiting);
      const unavailable = {
        ...item,
        status: invalid ? "error" : item.status,
        plan: undefined,
        limits: undefined,
        models: []
      };
      if (!waiting) return unavailable;
      const cached = reports.find((row) => row.program === item.program);
      if (
        !cached ||
        cached.status === "disabled" ||
        cached.settings?.executablePath !== item.settings?.executablePath
      )
        return unavailable;
      // Changing the config sources can change the account. Keep the settings
      // page in place, but don't offer the old models in a picker during the check.
      if (cached.settings?.inheritUserConfig !== item.settings?.inheritUserConfig)
        return {
          ...unavailable,
          settingsPreview: cached.status === "ready" ? cached : cached.settingsPreview
        };
      retained.add(item.program);
      return { ...cached, settings: item.settings ?? cached.settings, refreshing: true };
    });
    const previous = sources;
    sources = programSources(reports).map((source) => {
      if (!retained.has(source.program)) return source;
      const cached = previous.find((item) => item.key === source.key);
      return cached ? { ...cached, refreshing: true } : source;
    });
    scheduleReset(serverTime);
  }

  async function read(program) {
    followBackend();
    const seq = ++revision;
    if (program) {
      reports = reports.map((item) => (item.program === program ? { ...item, refreshing: true } : item));
      sources = sources.map((item) => (item.program === program ? { ...item, refreshing: true } : item));
      notify();
    }
    try {
      const data = program
        ? await api("/api/local-programs/refresh", { method: "POST", json: { program } })
        : await api("/api/local-programs");
      if (seq !== revision || backend !== identity()) return;
      if (writes.length) {
        reread = true;
        return;
      }
      accept(data.programs, data.serverTime);
    } catch (error) {
      if (seq !== revision || backend !== identity()) return;
      const failed = (item) =>
        program && item.program !== program
          ? item
          : {
              ...item,
              refreshing: false,
              settingsPreview: undefined,
              limits: undefined,
              models: item.models.map((model) => ({ ...model, exhaustedLimit: undefined })),
              status: item.status === "unknown" ? "error" : item.status
            };
      reports = reports.map(failed);
      sources = sources.map(failed);
      showToast(error.message || ui("本机程序检测失败"));
    }
    notify();
  }

  // The chooser and the program page share the same pending visibility,
  // permission and effort choices, even while a save is waiting on the server.
  function preview({ forSettings = false } = {}) {
    if (!writes.length && !forSettings) return reports;
    return reports.map((report) => {
      const item = forSettings && report.settingsPreview ? report.settingsPreview : report;
      let settings = report.settings;
      if (!settings) return report;
      for (const change of writes) if (change.program === item.program) settings = change.edit(settings);
      if (item === report && settings === report.settings) return report;
      // Reports fold saved overrides into defaultEffort. A reset must stop showing
      // that override until the program's own default arrives with the response.
      const savedEfforts = item.settings?.modelEfforts ?? {};
      const models = item.models.map((model) => ({
        ...model,
        hidden: settings.hiddenModels?.includes(model.id) ?? model.hidden,
        defaultEffort:
          settings.modelEfforts?.[model.id] ??
          (Object.hasOwn(savedEfforts, model.id) ? undefined : model.defaultEffort)
      }));
      return { ...item, settings, models, refreshing: report.refreshing };
    });
  }

  // Replay each pending edit on the last *accepted* settings. If a write fails,
  // the next edit cannot silently re-submit the rejected path, flag or level.
  async function save(program, edit) {
    followBackend();
    const queue = writes;
    queue.push({ program, edit });
    notify();
    if (queue.length > 1) return;
    while (queue.length && queue === writes && backend === identity()) {
      const change = queue[0];
      const item = reports.find((row) => row.program === change.program);
      try {
        if (!item?.settings) throw new Error(ui("本机程序检测失败"));
        const settings = overrides(change.edit(item.settings));
        const data = await api("/api/local-programs/settings", {
          method: "POST",
          json: { program: change.program, settings }
        });
        if (queue !== writes || backend !== identity()) return;
        const saved = data.programs.find((row) => row.program === change.program);
        if (!saved?.settings) throw new Error(ui("保存未完成"));
        revision++;
        accept(
          reports.map((row) => (row.program === change.program ? saved : row)),
          data.serverTime
        );
      } catch (error) {
        if (queue !== writes || backend !== identity()) return;
        showToast(error.message || ui("保存未完成"));
      }
      queue.shift();
      notify();
    }
    if (reread && queue === writes && backend === identity()) {
      reread = false;
      void read();
    }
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

  function changed() {
    if (!listeners.size) return;
    followBackend();
    if (writes.length) reread = true;
    else void read();
  }

  return {
    current() {
      followBackend();
      return writes.length ? programSources(preview()) : sources;
    },
    displayName(profileId) {
      followBackend();
      return labels.get(profileId);
    },
    list(options) {
      followBackend();
      return preview(options);
    },
    save,
    login,
    refresh: read,
    watch(listener) {
      listeners.add(listener);
      changed();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          clearTimeout(resetTimer);
          resetChecks.clear();
        }
      };
    },
    changed
  };
}
