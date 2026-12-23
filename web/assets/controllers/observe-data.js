import { ui } from "../ui/language.js";

const LEDGER_PATH = (projectId) => `/api/projects/${encodeURIComponent(projectId)}/ledger`;
/** The most requirements one ledger read returns. */
const LEDGER_PAGE = 200;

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

export function createObserveData({ local, now = () => new Date() }) {
  let entry;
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

  function publicEntry(entry) {
    return {
      origin: entry.origin,
      name: entry.name,
      role: entry.role,
      local: entry.local,
      status: entry.status,
      lastSeen: entry.lastSeen,
      error: entry.error
    };
  }

  function publicState() {
    return { ...scoped(filter), filter: { ...filter } };
  }

  function setStatus(entry, status, error = "") {
    const previous = entry.status;
    if (previous === status && entry.error === error) return;
    if (status === "offline" && previous === "online") entry.lastSeen = stamp();
    entry.status = status;
    entry.error = error;
    notify();
  }

  function adoptSnapshot(entry, snapshot) {
    if (!snapshot || !Array.isArray(snapshot.projects) || !Array.isArray(snapshot.tasks)) return;
    entry.snapshot = { projects: snapshot.projects, tasks: snapshot.tasks };
    entry.snapshotSignature = snapshot.projects
      .map((project) => project.projectId)
      .filter(Boolean)
      .sort()
      .join(",");
    if (entry.status !== "online") setStatus(entry, "online");
    else notify();
    void loadRequirements(entry);
  }

  /**
   * Read every project's requirement ledger from this node.
   *
   * The sidebar counts requirements, not Main sessions, so the port reads the
   * records the requirement view will also use. A project whose ledger cannot
   * be read contributes no count instead of failing the node.
   */
  async function loadRequirements(entry, { force = false } = {}) {
    const projects = entry.snapshot?.projects ?? [];
    const signature = entry.snapshotSignature ?? "";
    if (!force && entry.requirementsSignature === signature && entry.requirementsLoaded) return;
    entry.requirementsLoaded = true;
    entry.requirementsSignature = signature;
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
            const result = await readLocal(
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
          // eslint-disable-next-line no-restricted-syntax -- one project's ledger may be unavailable on an older node; that project contributes no count and other projects remain visible
        } catch {
          failed = true;
          next.set(project.projectId, []);
        }
      })
    );
    // A read begun after this one knows better, whichever ends first.
    if (entry.disposed || read !== entry.requirementsRead) return;
    entry.requirements = next;
    // A ledger that could not be read is retried by the next snapshot or
    // catalog change instead of being remembered as an empty list.
    if (failed) entry.requirementsLoaded = false;
    notify();
  }

  function readLocal(path, options = {}) {
    return local.request(nodePath(path), {
      ...options,
      headers: { ...options.headers, ...READ_ONLY_HEADERS }
    });
  }

  function createEntry() {
    return {
      origin: local.origin,
      name: local.name,
      role: local.role ?? "internal",
      local: true,
      status: "connecting",
      lastSeen: undefined,
      error: "",
      snapshot: undefined,
      requirements: new Map(),
      requirementsLoaded: false,
      requirementsSignature: "",
      disposed: false
    };
  }

  function adoptLocal() {
    if (!entry) return;
    if (entry.origin !== local.origin) {
      // The page works in another computer now; nothing read from the last one belongs to it.
      entry.disposed = true;
      entry = createEntry();
      filter = { nodeOrigin: "", projectId: "" };
      notify();
    }
    const status = local.status();
    if (status !== "online") {
      if (status !== entry.status) setStatus(entry, status);
      return;
    }
    const snapshot = local.snapshot();
    if (snapshot) adoptSnapshot(entry, { projects: snapshot.projects || [], tasks: snapshot.tasks || [] });
    else if (entry.status !== status) setStatus(entry, status);
  }

  function nodesInScope() {
    return entry ? [publicEntry(entry)] : [];
  }

  function scoped(next = filter) {
    const nodes = nodesInScope();
    if (entry?.status !== "online" || (next.nodeOrigin && next.nodeOrigin !== local.origin))
      return { nodes, projects: [], tasks: [], requirements: [] };
    const matches = (record) => !next.projectId || record.projectId === next.projectId;
    const projects = (entry.snapshot?.projects ?? [])
      .filter(matches)
      .map((project) => ({ ...project, origins: [local.origin] }));
    const tasks = (entry.snapshot?.tasks ?? []).filter(matches);
    const requirements = [];
    for (const [projectId, rows] of entry.requirements) {
      if (next.projectId && projectId !== next.projectId) continue;
      for (const row of rows) requirements.push({ ...row, projectId, origin: local.origin });
    }
    return { nodes, projects, tasks, requirements };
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
    if (!entry) {
      entry = createEntry();
      adoptLocal();
    }
    notify();
    return publicState();
  }

  function dispose() {
    disposed = true;
    listeners.clear();
    if (entry) entry.disposed = true;
    entry = undefined;
  }

  return {
    start,
    dispose,
    /** The page's own catalog changed; re-read the local provider. */
    localChanged() {
      if (disposed) return publicState();
      adoptLocal();
      return publicState();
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
    statusOf(origin) {
      return entry && origin === local.origin ? entry.status : "absent";
    },
    async read(origin, path, options) {
      if (!entry || origin !== local.origin) throw new Error(ui`未知节点：${origin}`);
      return readLocal(path, options);
    },
    async refreshRequirements(origin) {
      if ((!origin || origin === local.origin) && entry?.status === "online" && entry.snapshot)
        await loadRequirements(entry, { force: true });
    }
  };
}
