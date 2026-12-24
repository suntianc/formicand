import { ui } from "../ui/language.js";
import { applyCatalogRecord } from "./catalog-records.js";
import { computerBaseUrl } from "./management-client.js";
import { createManagementEventClient } from "./management-events.js";
import { attentionOf } from "./session-attention.js";

/** This window's own computer. */
export const LOCAL = "";
const STORE_KEY = "formicand.computers.v1";
const FIRST_RETRY_MS = 2000;
const LAST_RETRY_MS = 60_000;

const baseUrlOf = (id) => (id === LOCAL ? "" : computerBaseUrl(id));

/** The computers this window knew last time, so its sidebar opens in the shape it closed in. */
function readKnown(storage) {
  try {
    const saved = JSON.parse(storage?.getItem(STORE_KEY) ?? "null");
    if (typeof saved?.self !== "string" || !Array.isArray(saved.others)) return null;
    const others = saved.others.filter(
      (entry) => typeof entry?.id === "string" && typeof entry.name === "string"
    );
    return { name: saved.self, others };
    // eslint-disable-next-line no-restricted-syntax -- 记住的电脑清单只影响打开时的第一眼，读不出来就等 Queen 告诉
  } catch {
    return null;
  }
}

/**
 * The owner's computers as this window sees them: its own, and the others
 * paired with the same Queen, each linked to this one directly.
 *
 * The page works in one of them at a time, through the shared management
 * client. The others that are online are followed quietly, each by its own
 * snapshot and event stream, so the sidebar can say which one waits for the
 * owner and list its sessions; this computer's notices keep coming while the
 * page works elsewhere.
 */
export function createComputers({
  storage,
  /** Who answers at a base URL, with the session this window may use there. */
  reach,
  transportHeaders,
  /** The live lists of the computer the page works in. */
  current,
  isUnread,
  /** One observer of finished work and new questions for a computer the page is not working in. */
  createNotices,
  /** Whether the page can leave what it is doing now. */
  canLeave = () => true,
  /** Move the page's work to a computer, opening on a session of it if one is named; answers whether it got there. */
  enter,
  localSystem,
  readSystem = async () => undefined,
  retryMs = FIRST_RETRY_MS,
  showToast = () => {}
}) {
  let known = readKnown(storage);
  let self = { fingerprint: null, name: known?.name ?? "" };
  let others = (known?.others ?? []).map(({ id, name, system }) => ({
    id,
    name,
    system,
    online: false,
    controllable: false
  }));
  let shown = LOCAL;
  let moving = null;
  /** Each computer's lists as last seen, kept while it is away. */
  const catalogs = new Map();
  const watches = new Map();
  const systems = new Map();
  const listeners = new Set();
  let disposed = false;
  let announced = false;

  /** Many events can land in one turn; whoever draws hears of them once. */
  function changed() {
    if (announced || disposed) return;
    announced = true;
    queueMicrotask(() => {
      announced = false;
      if (!disposed) for (const listener of listeners) listener();
    });
  }

  const listsOf = (id) => (id === shown ? current() : catalogs.get(id));

  function describe({ id, name, online, controllable, problem, system }) {
    const lists = listsOf(id);
    return {
      id,
      name,
      system: systems.get(id) ?? system,
      local: id === LOCAL,
      shown: id === shown,
      online,
      controllable,
      problem,
      attention: attentionOf(lists?.tasks ?? [], isUnread)
    };
  }
  const local = () =>
    describe({
      id: LOCAL,
      name: self.name || ui("本机"),
      online: true,
      controllable: true,
      system: localSystem
    });
  const list = () => [local(), ...others.map(describe)];
  const find = (id) => list().find((entry) => entry.id === id);

  /* ------------------------------------------------ the ones not on screen */

  function watch(id) {
    const entry = { client: undefined, timer: undefined, wait: retryMs };
    watches.set(id, entry);
    const mine = () => watches.get(id) === entry;
    const notices = createNotices(id);
    const known = catalogs.get(id);
    // What the page showed a moment ago is the start; the first snapshot reports what changed since.
    if (known?.backendId) notices.snapshot(known);
    const again = () => {
      if (!mine()) return;
      entry.client?.stop();
      entry.client = undefined;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => void open(), entry.wait);
      entry.wait = Math.min(entry.wait * 2, LAST_RETRY_MS);
    };
    async function open() {
      let answer;
      try {
        answer = await reach({ baseUrl: baseUrlOf(id), reuse: true });
      } catch (error) {
        console.warn("另一台电脑的会话暂时读不到", error.message);
        again();
        return;
      }
      if (!mine()) return;
      const { backendId } = answer.backend;
      entry.client = createManagementEventClient({
        backendId,
        baseUrl: baseUrlOf(id),
        headers: transportHeaders,
        retryDelayMs: 1000,
        onSnapshot(snapshot) {
          if (!mine()) return;
          entry.wait = retryMs;
          catalogs.set(id, {
            backendId,
            projects: [...(snapshot.projects ?? [])],
            tasks: [...(snapshot.tasks ?? [])]
          });
          notices.snapshot(snapshot);
          changed();
        },
        onEvent(record) {
          if (!mine()) return;
          notices.event(record);
          if (applyCatalogRecord(catalogs.get(id), record)) changed();
        },
        onReset({ reason }) {
          // Another backend answers there now, so this one is asked who it is again.
          if (reason === "backend_mismatch") again();
        },
        onStatus(status) {
          if (status === "failed" || status === "unauthorized") again();
        }
      });
      void entry.client.start();
    }
    void open();
  }
  function unwatch(id) {
    const entry = watches.get(id);
    if (!entry) return;
    watches.delete(id);
    clearTimeout(entry.timer);
    entry.client?.stop();
  }

  /** Follow each computer that can be asked and is not on screen; with one computer there is none. */
  function sync() {
    const wanted = new Set(
      list()
        .filter((entry) => entry.id !== shown && entry.online && entry.controllable)
        .map((entry) => entry.id)
    );
    for (const id of watches.keys()) if (!wanted.has(id)) unwatch(id);
    for (const id of wanted) if (!watches.has(id)) watch(id);
    learnSystems();
  }

  /** Ask Queen which system each computer runs, once; while she cannot say, it is asked again later. */
  function learnSystems() {
    for (const { id, online } of others)
      if (online && !systems.has(id)) {
        systems.set(id, undefined);
        readSystem(id).then(
          (system) => {
            if (!system) {
              systems.delete(id);
              return;
            }
            systems.set(id, system);
            remember();
            changed();
          },
          (error) => {
            systems.delete(id);
            console.warn("没能读到这台电脑的系统", error);
          }
        );
      }
  }

  function remember() {
    try {
      if (others.length)
        storage?.setItem(
          STORE_KEY,
          JSON.stringify({
            self: self.name,
            others: others.map(({ id, name, system }) => ({ id, name, system: systems.get(id) ?? system }))
          })
        );
      else storage?.removeItem(STORE_KEY);
      // eslint-disable-next-line no-restricted-syntax -- 存储被禁用或写满时，清单只是下次打开晚一点出现
    } catch {
      /* The list comes from Queen again. */
    }
  }

  /** One JSON request to a computer, whichever one the page works in. */
  async function request(id, path, { headers, ...options } = {}) {
    const response = await fetch(`${baseUrlOf(id)}${path}`, {
      ...options,
      headers: { ...transportHeaders, ...headers }
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error || ui("联系不上这台电脑，请稍后重试。"));
    return answer;
  }

  /* ---------------------------------------------------------------- moving */

  function move(id, taskId) {
    const attempt = { id };
    moving = attempt;
    attempt.arrival = arrive(attempt, taskId);
    return attempt.arrival;
  }
  async function arrive(attempt, taskId) {
    const { id } = attempt;
    const leaving = current();
    // One that Queen no longer has is not kept.
    if (leaving && find(shown))
      catalogs.set(shown, { ...leaving, projects: [...leaving.projects], tasks: [...leaving.tasks] });
    shown = id;
    unwatch(id);
    changed();
    const arrived = await enter({
      computer: find(id),
      baseUrl: baseUrlOf(id),
      seen: catalogs.get(id),
      taskId
    });
    if (moving === attempt) moving = null;
    if (shown !== id) return false;
    // The one just left is followed from here on; asking for it earlier would race the page's own requests.
    sync();
    changed();
    return arrived;
  }

  /** Work in another computer, or go back to this one; `taskId` names the session to open there. */
  async function show(id, { taskId } = {}) {
    if (id === shown) {
      // Already on the way there: whoever asks again waits for the same arrival.
      if (moving) return moving.arrival;
      // One the page never got into is tried again.
      if (id === LOCAL || current()) return true;
    }
    const target = find(id);
    if (!target) return false;
    if (!target.online) {
      showToast(ui`${target.name} 不在线`, { tone: "warn" });
      return false;
    }
    if (!target.controllable) {
      showToast(
        target.problem === "outdated"
          ? ui`${target.name} 上的 Formicand 版本太旧，升级后才能在这里操作`
          : ui`${target.name} 在线，但这台电脑连不上它，请检查那边的防火墙`,
        { tone: "warn" }
      );
      return false;
    }
    if (!canLeave()) return false;
    return move(id, taskId);
  }

  return {
    LOCAL,
    list,
    /** Whether there is more than this computer. */
    many: () => others.length > 0,
    shown: () => find(shown) ?? local(),
    /** The computer Queen knows by this device id, this one included. */
    ofDevice: (device) => find(device === self.fingerprint ? LOCAL : device),
    isLocal: () => shown === LOCAL,
    moving: () => moving !== null,
    /** The projects and sessions of a computer that is not on screen, or undefined until they were read. */
    lists: (id) => listsOf(id),
    /** The computer not on screen that holds a session. */
    holding: (taskId) =>
      list().find(
        (entry) => entry.id !== shown && listsOf(entry.id)?.tasks.some((task) => task.taskId === taskId)
      )?.id,
    show,
    request,
    /** The same to the Formicand on a paired device, by the id Queen knows it by. */
    ask: (device, path, { method = "GET", body } = {}) =>
      request(device === self.fingerprint ? LOCAL : device, path, {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        body: body && JSON.stringify(body)
      }),
    /** How the desktop host reaches the others; until it has read who they are, those known last time stay. */
    adopt(computers) {
      if (!computers.known) return;
      const before = find(shown);
      self = { fingerprint: computers.id, name: computers.name };
      others = computers.others.map((computer) => ({
        ...computer,
        system: others.find((entry) => entry.id === computer.id)?.system
      }));
      const gone = (id) => id !== LOCAL && !others.some((entry) => entry.id === id);
      for (const id of [...watches.keys()].filter(gone)) unwatch(id);
      for (const id of [...catalogs.keys()].filter(gone)) catalogs.delete(id);
      remember();
      const now = find(shown);
      if (!now) {
        showToast(ui`${before?.name ?? ""} 已不在 Queen 的设备里，已回到这台电脑`, { tone: "warn" });
        void move(LOCAL);
        return;
      }
      sync();
      changed();
      // It was away, and the page never got in or lost it: try once more now that it is back.
      if (shown !== LOCAL && now.controllable && !before.controllable && !moving)
        void enter({ computer: now, baseUrl: baseUrlOf(shown), again: true });
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Something the marks are read from changed outside: the page's own lists, or what has been seen. */
    refresh: changed,
    learnSystems,
    dispose() {
      disposed = true;
      for (const id of [...watches.keys()]) unwatch(id);
      listeners.clear();
    }
  };
}
