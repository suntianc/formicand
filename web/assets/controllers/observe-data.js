import { ui } from "../ui/language.js";

const LEDGER_PATH = (projectId) => `/api/projects/${encodeURIComponent(projectId)}/ledger`;
/** The most requirements one ledger read returns. */
const LEDGER_PAGE = 200;
/** The most one computer is asked at once: the link to it carries 64, the work done there included. */
const MAX_READS = 16;

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;
/**
 * What every request of this port carries: observation only watches nodes.
 *
 * The backend answers these reads from its stored records and leaves that
 * node's pending deliveries for its own work entry or periodic pass.
 * Work uses the same session and omits this marker on its own reads.
 */
const READ_ONLY_HEADERS = { "x-formicand-read-only": "1" };

/**
 * A node read is always a path on that node.
 *
 * The management client passes an absolute URL through to `fetch`, so an
 * absolute or protocol-relative value here would send this node's credential
 * to another origin. The port therefore accepts only a rooted, single-slash
 * path.
 */
function nodePath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || ABSOLUTE_URL.test(path))
    throw new Error(ui("节点读取只接受相对路径"));
  return path;
}

/**
 * Every project carries a misc requirement for changes no feature owns. It is
 * shown and counted only once a development hangs on it; until then it is no
 * work to observe.
 */
const observed = (requirement) => requirement.kind !== "misc" || requirement.developments > 0;

/**
 * The observation's read-only port over the owner's computers.
 *
 * `sources()` names each one with its state, its lists as last seen and how to
 * ask it. All are followed alike, whichever the work entry is in, and one that
 * goes away leaves the others as they were.
 *
 * @param {object} options
 * @param {() => {origin: string, name: string, system?: string, role?: string, local: boolean,
 *   status: string, snapshot?: {projects: object[], tasks: object[]}, request: Function}[]} options.sources
 */
export function createObserveData({ sources, now = () => new Date() }) {
  /** origin → what is held of that computer, in the order `sources` gives them. */
  let entries = new Map();
  let started = false;
  const listeners = new Set();
  let filter = { nodeOrigin: "", projectId: "" };
  let disposed = false;

  function stamp() {
    return now().toISOString();
  }

  function notify() {
    if (disposed) return;
    const state = publicState();
    for (const listener of listeners) listener(state);
  }

  function publicEntry({ source, status, lastSeen }) {
    return {
      origin: source.origin,
      name: source.name,
      system: source.system,
      role: source.role ?? "internal",
      local: source.local,
      status,
      lastSeen
    };
  }

  function publicState() {
    return { ...scoped(filter), filter: { ...filter } };
  }

  /** Take one computer as it is now. */
  function adopt(entry, source) {
    entry.source = source;
    if (source.status === "offline" && entry.status === "online") entry.lastSeen = stamp();
    // What changed there while it was away was not told: its ledgers are read again.
    if (source.status !== "online") entry.requirementsLoaded = false;
    entry.status = source.status;
    if (source.status !== "online" || !source.snapshot) return;
    const { projects = [], tasks = [] } = source.snapshot;
    entry.snapshot = { projects, tasks };
    entry.snapshotSignature = projects
      .map((project) => project.projectId)
      .filter(Boolean)
      .sort()
      .join(",");
    void loadRequirements(entry);
  }

  /**
   * Read every project's requirement ledger from this node.
   *
   * The sidebar counts requirements, not Main sessions, so the port reads the
   * records the requirement view will also use. A project whose ledger cannot
   * be read keeps its last count instead of failing the node.
   */
  async function loadRequirements(entry, { force = false } = {}) {
    const projects = entry.snapshot?.projects ?? [];
    const signature = entry.snapshotSignature ?? "";
    if (!force && entry.requirementsSignature === signature && entry.requirementsLoaded) return;
    entry.requirementsLoaded = true;
    entry.requirementsSignature = signature;
    entry.reading = true;
    const read = (entry.requirementsRead = (entry.requirementsRead ?? 0) + 1);
    const next = new Map();
    let failed = false;
    await Promise.all(
      projects.map(async (project) => {
        if (!project?.projectId) return;
        try {
          // The ledger answers a page at a time; the list and its counts need every requirement.
          const requirements = [];
          const seen = new Set();
          let after = "";
          for (;;) {
            const result = await readFrom(
              entry,
              `${LEDGER_PATH(project.projectId)}?limit=${LEDGER_PAGE}&after=${encodeURIComponent(after)}`
            );
            const page = Array.isArray(result?.requirements) ? result.requirements : [];
            const fresh = page.filter((row) => row?.requirementId && !seen.has(row.requirementId));
            for (const row of fresh) seen.add(row.requirementId);
            requirements.push(...fresh);
            // A short page is the last; a page with nothing new means the node
            // did not page at all, so reading on would only repeat it.
            if (page.length < LEDGER_PAGE || !fresh.length) break;
            after = page.at(-1).requirementId;
          }
          next.set(project.projectId, requirements.filter(observed));
          // eslint-disable-next-line no-restricted-syntax -- one project's ledger may be unavailable for a while; that project keeps what was read before and the others remain visible
        } catch {
          failed = true;
          next.set(project.projectId, entry.requirements.get(project.projectId) ?? []);
        }
      })
    );
    // A read begun after this one knows better, whichever ends first.
    if (entry.disposed || read !== entry.requirementsRead) return;
    entry.reading = false;
    entry.requirements = next;
    // A ledger that could not be read is retried by the next snapshot or
    // catalog change instead of being remembered as an empty list.
    if (failed) entry.requirementsLoaded = false;
    notify();
  }

  function ask(entry, path, options = {}) {
    return entry.source.request(nodePath(path), {
      ...options,
      headers: { ...options.headers, ...READ_ONLY_HEADERS }
    });
  }

  /** The reads of one computer take turns. */
  async function readFrom(entry, path, options) {
    while (entry.asking >= MAX_READS) await new Promise((next) => entry.waiting.push(next));
    entry.asking += 1;
    try {
      return await ask(entry, path, options);
    } finally {
      entry.asking -= 1;
      entry.waiting.shift()?.();
    }
  }

  function entryOf(origin) {
    const entry = entries.get(origin);
    if (!entry) throw new Error(ui`未知节点：${origin}`);
    return entry;
  }

  function createEntry() {
    return {
      source: undefined,
      status: "connecting",
      lastSeen: undefined,
      snapshot: undefined,
      requirements: new Map(),
      requirementsLoaded: false,
      requirementsSignature: "",
      reading: false,
      asking: 0,
      waiting: [],
      disposed: false
    };
  }

  /** Follow the computers there are now; what was held of one that is gone goes with it. */
  function adoptAll() {
    const held = entries;
    entries = new Map();
    for (const source of sources()) {
      const entry = held.get(source.origin) ?? createEntry();
      held.delete(source.origin);
      entries.set(source.origin, entry);
      adopt(entry, source);
    }
    for (const gone of held.values()) gone.disposed = true;
    notify();
  }

  const nodesInScope = () => [...entries.values()].map(publicEntry);

  function scoped(next = filter) {
    const projects = [];
    const tasks = [];
    const requirements = [];
    const matches = (record) => !next.projectId || record.projectId === next.projectId;
    for (const [origin, entry] of entries) {
      if (entry.status !== "online" || (next.nodeOrigin && next.nodeOrigin !== origin)) continue;
      for (const project of entry.snapshot?.projects ?? [])
        if (matches(project)) projects.push({ ...project, origin });
      for (const task of entry.snapshot?.tasks ?? []) if (matches(task)) tasks.push({ ...task, origin });
      for (const [projectId, rows] of entry.requirements)
        if (matches({ projectId })) for (const row of rows) requirements.push({ ...row, projectId, origin });
    }
    return { nodes: nodesInScope(), projects, tasks, requirements };
  }

  function counts(next = filter) {
    const data = scoped(next);
    const projectCounts = new Map();
    for (const requirement of data.requirements)
      projectCounts.set(requirement.projectId, (projectCounts.get(requirement.projectId) || 0) + 1);
    return {
      requirements: data.requirements.length,
      runs: data.tasks.filter((task) => ["running", "waiting"].includes(task.status)).length,
      projects: projectCounts
    };
  }

  /* ------------------------------------------------------------- lifecycle */

  function start() {
    started = true;
    adoptAll();
    return publicState();
  }

  function dispose() {
    disposed = true;
    listeners.clear();
    for (const entry of entries.values()) entry.disposed = true;
    entries.clear();
  }

  return {
    start,
    dispose,
    /** A computer came, went or changed, or its lists did. */
    changed() {
      if (started && !disposed) adoptAll();
    },
    nodes: nodesInScope,
    projects: () => scoped(filter).projects,
    scoped,
    counts,
    /** Observe every status, snapshot and filter change; returns the unsubscriber. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    filter: () => ({ ...filter }),
    setFilter(next = {}) {
      filter = {
        nodeOrigin: typeof next.nodeOrigin === "string" ? next.nodeOrigin : "",
        projectId: typeof next.projectId === "string" ? next.projectId : ""
      };
      notify();
      return publicState();
    },
    statusOf: (origin) => entries.get(origin)?.status ?? "absent",
    async read(origin, path, options) {
      return readFrom(entryOf(origin), path, options);
    },
    /** What the person does there goes at once, ahead of the reads that wait. */
    async send(origin, path, options) {
      return ask(entryOf(origin), path, options);
    },
    /**
     * Read the ledgers again: a new requirement changes no list the port is told of.
     * Of all computers, those still answering are left to; one that was just written to is read anew.
     */
    async refreshRequirements(origin) {
      await Promise.all(
        [...entries.values()]
          .filter((entry) => (origin ? entry.source.origin === origin : !entry.reading))
          .filter((entry) => entry.status === "online" && entry.snapshot)
          .map((entry) => loadRequirements(entry, { force: true }))
      );
    }
  };
}
