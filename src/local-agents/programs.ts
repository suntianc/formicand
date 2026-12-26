import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestInputError } from "../kit/request-input-error.js";
import {
  antigravityPool,
  antigravityRecovered,
  compareAntigravityVersions,
  probeAntigravity
} from "./antigravity-probe.js";
import { probeClaude } from "./claude-probe.js";
import { probeCodex } from "./codex-probe.js";
import { createProgramLocator } from "../platform/local-program-executable.js";
import { openLoginTerminal } from "../platform/local-program-login.js";
import {
  isLoginError,
  ProbeFailure,
  readCommand,
  untilAborted,
  type DeferredExit,
  type ProbeResult,
  type UsageWindow
} from "./probe.js";
import {
  LOCAL_PROGRAMS,
  LocalSelectionError,
  PROGRAM_LABELS,
  type LocalProgram,
  type LocalSelection
} from "./selection.js";
import { quotaMessage, type ExhaustedLimit } from "./launch.js";
import { programSettings, type LocalProgramsConfig } from "./settings.js";

type Status =
  "unknown" | "disabled" | "not_installed" | "outdated" | "not_logged_in" | "timeout" | "error" | "ready";
interface Reading extends ProbeResult {
  status: Status;
  installed?: boolean;
  version?: string;
  executablePath?: string;
  error?: string;
}

interface Options {
  config(): LocalProgramsConfig | undefined;
  save(program: LocalProgram, settings: unknown): Promise<void>;
  changed(program: LocalProgram, refreshing: boolean): Promise<void>;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

interface Entry {
  reading?: Reading;
  checkedAt?: number;
  retiring?: Promise<void>;
  job?: { controller: AbortController; done: Promise<void>; started: number };
  rejected?: Map<string, { at: number; limit: ExhaustedLimit }>;
}

const CACHE_MS = 60_000;
const REPEAT_MS = 750;
const DISPATCH_WAIT_MS = 4000;

function exhausted(selection: LocalSelection, { id, usedPercent, resetsAt }: UsageWindow) {
  if (usedPercent < 100) return false;
  if (resetsAt && Date.parse(resetsAt) <= Date.now()) return false;
  // A model-specific pool being empty does not exhaust the account's other models.
  if (selection.program === "claude") {
    if (id === "seven_day_opus" || id === "seven_day_sonnet")
      return selection.model.toLowerCase().includes(id.slice("seven_day_".length));
    return id === "five_hour" || id === "seven_day" || id === "usage";
  }
  return selection.program === "codex" ? id.startsWith("codex:") : antigravityPool(id, selection.model);
}

async function inspect(
  program: LocalProgram,
  settings: ReturnType<typeof programSettings>,
  locate: ReturnType<typeof createProgramLocator>["locate"],
  signal: AbortSignal,
  exit: DeferredExit
): Promise<Reading> {
  const label = PROGRAM_LABELS[program];
  const info: Reading = { status: "unknown", models: [] };
  let cwd: string | undefined;
  let retiring: Promise<void> | undefined;
  try {
    const found = await untilAborted(locate(program, settings.executablePath, signal), signal);
    if (!found)
      return {
        ...info,
        status: "not_installed",
        installed: false,
        error: "找不到 " + label + "，请安装程序或检查指定的位置"
      };
    info.installed = true;
    info.executablePath = found.executablePath;
    cwd = await mkdtemp(join(tmpdir(), "formicand-program-"));
    const context = { ...found, cwd, signal };
    const versionContext =
      program === "antigravity"
        ? {
            ...context,
            env: {
              ...context.env,
              GEMINI_HOME: cwd,
              ANTIGRAVITY_HOME: join(cwd, "antigravity-cli"),
              AGY_CLI_DISABLE_AUTO_UPDATE: "true"
            }
          }
        : context;
    const output = await readCommand(versionContext, ["--version"]);
    const version = /(?:^|[^\d.])(\d+\.\d+\.\d+)(?!\d)/.exec(output)?.[1];
    if (!version) throw new ProbeFailure();
    info.version = version;
    if (program === "antigravity" && compareAntigravityVersions(version, [1, 5, 1]) < 0)
      return { ...info, status: "outdated", error: "Antigravity 版本过低，请更新到 1.5.1 或更高版本" };
    const result =
      program === "claude"
        ? await probeClaude(context, settings.inheritUserConfig, {
            shutdown: exit.shutdown,
            defer(wait) {
              retiring = wait;
            }
          })
        : program === "codex"
          ? await probeCodex(context, settings.inheritUserConfig)
          : await probeAntigravity(context, version);
    if (result.loggedIn !== true)
      throw new ProbeFailure(result.loggedIn === false ? "not_logged_in" : "error");
    return { ...info, ...result, status: "ready" };
  } catch (error) {
    if (signal.aborted) return { ...info, status: "timeout", error: label + " 检测超时，请重新检测" };
    if (isLoginError(error))
      return { ...info, status: "not_logged_in", loggedIn: false, error: label + " 尚未登录，请先登录" };
    if (error instanceof ProbeFailure && error.reason === "outdated")
      return { ...info, status: "outdated", error: label + " 不支持所需的接口，请更新程序" };
    return { ...info, status: "error", error: label + " 检测失败，请检查程序位置和版本后重新检测" };
  } finally {
    if (cwd) {
      const directory = cwd;
      const remove = () => rm(directory, { recursive: true, force: true, maxRetries: 3 });
      if (retiring) exit.defer(retiring.finally(remove));
      else await remove();
    }
  }
}

/** One cache per backend. Page reads never wait for discovery. */
export function createLocalPrograms(options: Options) {
  const shutdown = new AbortController();
  const { locate, idle } = createProgramLocator(options.env ?? process.env, shutdown.signal);
  const cache = new Map<LocalProgram, Entry>();
  const settings = (program: LocalProgram) => programSettings(options.config(), program);

  function notify(program: LocalProgram, refreshing: boolean) {
    if (!shutdown.signal.aborted)
      void options.changed(program, refreshing).catch((error: unknown) => {
        console.error(
          "[formicand] 本机程序状态通知失败",
          program,
          error instanceof Error ? error.name : "Error"
        );
      });
  }

  function start(program: LocalProgram, force = false) {
    const config = settings(program);
    if (!config.enabled || shutdown.signal.aborted) return;
    const entry: Entry = cache.get(program) ?? {};
    cache.set(program, entry);
    if (entry.job && !entry.job.controller.signal.aborted) return;
    if (entry.checkedAt && Date.now() - entry.checkedAt < (force ? REPEAT_MS : CACHE_MS)) return;
    const previous = entry.job?.done;
    const rejections = new Map(entry.rejected);
    const started = Date.now();
    const controller = new AbortController();
    const done = (async () => {
      // A changed executable can replace an in-flight probe only after its process has exited.
      await previous;
      await entry.retiring;
      if (entry.job?.controller !== controller || shutdown.signal.aborted) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? 20_000)]);
      const reading = await inspect(program, config, locate, signal, {
        shutdown: shutdown.signal,
        defer(work) {
          entry.retiring = work.catch((error: unknown) => {
            console.error(
              "[formicand] 本机程序退出清理失败",
              program,
              error instanceof Error ? error.name : "Error"
            );
          });
        }
      });
      if (!controller.signal.aborted) {
        entry.reading = reading;
        // get_usage is optional. A new model list alone says nothing about a
        // quota failure; only a more recent reading for that pool replaces it.
        for (const [id, rejection] of rejections) {
          // A runner may have rejected the same model during this probe,
          // even in the same millisecond that the probe started.
          if (rejection !== entry.rejected?.get(id) || !reading.limits) continue;
          if (
            reading.limits.some((row) => row.id === id) ||
            (program === "antigravity" && antigravityRecovered(id, reading.limits))
          )
            entry.rejected.delete(id);
        }
      }
    })()
      .catch((error: unknown) => {
        console.error(
          "[formicand] 本机程序检测清理失败",
          program,
          error instanceof Error ? error.name : "Error"
        );
        if (!controller.signal.aborted)
          entry.reading = { status: "error", models: [], error: PROGRAM_LABELS[program] + " 检测失败" };
      })
      .finally(() => {
        if (entry.job?.controller !== controller) return;
        delete entry.job;
        if (!controller.signal.aborted) {
          entry.checkedAt = Date.now();
          notify(program, false);
        }
      });
    entry.job = { controller, done, started };
    notify(program, true);
  }

  function view(program: LocalProgram) {
    const config = settings(program);
    const entry = cache.get(program);
    const reading: Reading = config.enabled
      ? (entry?.reading ?? { status: "unknown", models: [] })
      : { status: "disabled", models: [] };
    const limits = new Map(reading.limits?.map((row) => [row.id, row]));
    if (config.enabled && entry?.rejected) {
      for (const [id, { limit, at }] of entry.rejected) {
        const expires = limit.resetsAt ? Date.parse(limit.resetsAt) : at + CACHE_MS;
        if (expires <= Date.now()) entry.rejected.delete(id);
        else limits.set(id, { ...limits.get(id), ...limit, usedPercent: 100 });
      }
    }
    const windows = [...limits.values()];
    return {
      program,
      settings: config,
      ...reading,
      ...(windows.length ? { limits: windows } : {}),
      models: reading.models.map((model) => {
        const exhaustedLimit = windows.find((row) => exhausted({ program, model: model.id }, row));
        const quotaGroup =
          program === "antigravity"
            ? windows.find((row) => row.group && antigravityPool(row.id, model.id))?.group
            : undefined;
        const preferred = Object.hasOwn(config.modelEfforts, model.id)
          ? config.modelEfforts[model.id]
          : undefined;
        return {
          ...model,
          ...(exhaustedLimit ? { exhaustedLimit } : {}),
          ...(quotaGroup ? { quotaGroup } : {}),
          ...(preferred && model.levels.includes(preferred) ? { defaultEffort: preferred } : {}),
          hidden: config.hiddenModels.includes(model.id)
        };
      }),
      ...(entry?.checkedAt ? { checkedAt: new Date(entry.checkedAt).toISOString() } : {}),
      refreshing: Boolean(entry?.job && !entry.job.controller.signal.aborted)
    };
  }
  let saving = Promise.resolve();
  async function saveSettings(program: LocalProgram, value: unknown) {
    const previous = settings(program);
    await options.save(program, value);
    const next = settings(program);
    if (
      previous.enabled !== next.enabled ||
      previous.executablePath !== next.executablePath ||
      previous.inheritUserConfig !== next.inheritUserConfig
    ) {
      const entry = cache.get(program);
      if (entry) {
        entry.job?.controller.abort();
        delete entry.reading;
        delete entry.checkedAt;
        delete entry.rejected;
      }
      if (next.enabled) start(program);
      else notify(program, false);
    } else notify(program, view(program).refreshing);
    return snapshot();
  }
  function snapshot() {
    const programs = LOCAL_PROGRAMS.map(view);
    return { programs, refreshing: programs.some((item) => item.refreshing), serverTime: Date.now() };
  }
  return {
    snapshot,
    recordLimit(program: LocalProgram, limit: ExhaustedLimit) {
      const entry: Entry = cache.get(program) ?? {};
      entry.rejected ??= new Map();
      entry.rejected.set(limit.id, { at: Date.now(), limit });
      cache.set(program, entry);
      notify(program, view(program).refreshing);
    },
    async forDispatch(selection: LocalSelection) {
      const { program, model } = selection;
      const label = PROGRAM_LABELS[program];
      start(program);
      const entry = cache.get(program);
      const fresh = () => entry?.checkedAt && Date.now() - entry.checkedAt < CACHE_MS;
      // Admission and actual launch can share the same pending probe. Bound the wait
      // from its start so these two checks never spend two timeouts on one process.
      if (!fresh() && entry?.job) {
        const wait = entry.job.started + DISPATCH_WAIT_MS - Date.now();
        if (wait > 0) {
          const signal = AbortSignal.timeout(wait);
          try {
            await untilAborted(entry.job.done, signal);
          } catch (error) {
            if (error !== signal.reason) throw error;
          }
        }
      }
      const current = view(program);
      if (!current.settings.enabled) throw new LocalSelectionError(label + " 已停用，请在设置中启用该程序");
      const known = fresh();
      if (known && ["not_installed", "not_logged_in", "outdated"].includes(current.status))
        throw new LocalSelectionError(current.error ?? label + " 不可用，请在设置中重新检测");
      const ready = known && current.status === "ready";
      const offered = ready ? current.models.find((row) => row.id === model) : undefined;
      if (ready && current.models.length && !offered)
        throw new LocalSelectionError(label + " 已不再提供模型 " + model + "，请在设置中重新选择模型");
      const limit = offered
        ? offered.exhaustedLimit
        : current.limits?.find((row) => (ready || entry?.rejected?.has(row.id)) && exhausted(selection, row));
      if (limit) throw new LocalSelectionError(quotaMessage(program, limit));
      return {
        settings: current.settings,
        executablePath: current.settings.executablePath ?? (known ? current.executablePath : undefined),
        version: known ? current.version : undefined,
        subscription: Boolean(ready && current.plan),
        offered,
        // A slow recheck leaves the offer unknown. The last list still names the model for display.
        modelName: current.models.find((row) => row.id === model)?.name
      };
    },
    /** Main has no SSE subscription. Wait for the shared probes and expose only selectable models. */
    async availableModels() {
      const pending: Promise<void>[] = [];
      for (const program of LOCAL_PROGRAMS) {
        start(program);
        const job = cache.get(program)?.job;
        if (job) pending.push(job.done);
      }
      await Promise.all(pending);
      return LOCAL_PROGRAMS.map(view).flatMap(({ program, status, loggedIn, models, settings }) => {
        if (status !== "ready" || loggedIn !== true || !settings.enabled) return [];
        const available = models
          .filter(({ hidden, exhaustedLimit }) => !hidden && !exhaustedLimit)
          .map(({ profileId, id, name, levels, defaultEffort }) => ({
            profile: profileId,
            id,
            name,
            levels,
            defaultEffort
          }));
        return available.length
          ? [{ program, runPermission: settings.runPermission, models: available }]
          : [];
      });
    },
    status() {
      for (const program of LOCAL_PROGRAMS) start(program);
      return snapshot();
    },
    refresh(program?: LocalProgram) {
      for (const item of program ? [program] : LOCAL_PROGRAMS) start(item, true);
      return snapshot();
    },
    save(program: LocalProgram, value: unknown) {
      // Serialize the before/after comparison with the write. Two overlapping saves can
      // otherwise restore the initial path while leaving the intermediate probe active.
      const result = saving.then(() => saveSettings(program, value));
      saving = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
    /** A hidden model is still valid. An unchecked or timed-out catalog is not proof of removal. */
    problem(selection: LocalSelection) {
      // An Agent list may be opened before the program settings. Refresh only its referenced programs.
      start(selection.program);
      const current = view(selection.program);
      if (current.status === "disabled") return PROGRAM_LABELS[selection.program] + " 已停用";
      if (
        current.status === "not_installed" ||
        current.status === "outdated" ||
        current.status === "not_logged_in"
      )
        return current.error;
      if (
        current.status === "ready" &&
        current.models.length &&
        !current.models.some((model) => model.id === selection.model)
      )
        return PROGRAM_LABELS[selection.program] + " 已不再提供模型 " + selection.model;
      return undefined;
    },
    async login(program: LocalProgram) {
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
      const found = await locate(program, settings(program).executablePath, signal);
      if (!found)
        throw new RequestInputError("找不到 " + PROGRAM_LABELS[program] + "，请先安装或检查指定的位置");
      await openLoginTerminal(program, found.executablePath, found.env);
      return { opened: true, program };
    },
    async stop() {
      shutdown.abort();
      await saving;
      for (const entry of cache.values()) entry.job?.controller.abort();
      for (const entry of cache.values()) {
        await entry.job?.done;
        await entry.retiring;
      }
      await idle();
    }
  };
}

export type LocalPrograms = ReturnType<typeof createLocalPrograms>;
