import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Brain } from "./brain/brain.js";
import { BRAIN_TASK, openComputer } from "./computer.js";
import { closeControl, listenControl } from "./control.js";
import { controlAddress } from "../src/kit/link/local.js";
import { Devices } from "./devices.js";
import type { ComputerDriver } from "../src/kit/computer/computer-use.js";
import { detectInstallation, githubRepository, Updater } from "../src/kit/install/updater.js";
import { QUEEN } from "./product.js";
import { AGENT_API, AGENT_FEATURES, type AgentFeature } from "../src/kit/link/api.js";
import { loadIdentity, type AgentIdentity } from "./identity.js";
import { LinkServer, linkPort } from "./link-server.js";
import { NodeJobs } from "./node-jobs.js";
import { Nodes } from "./nodes.js";
import { Outputs } from "./outputs.js";
import { PairingCodes } from "./pairing.js";
import { Proposals } from "./proposals.js";
import { openSecretStore } from "./secrets.js";
import { serviceHandler } from "./service-routes.js";
import { tailscaleName } from "./tailscale.js";

export interface AgentStatus {
  app: "formicand-agent";
  version: string;
  /** The routes' version and what this Agent offers beyond them; see src/kit/link/api.ts. */
  api: number;
  features: AgentFeature[];
  pid: number;
  startedAt: string;
  home: string;
}

export interface AgentService {
  status: AgentStatus;
  /** Ends the service because it was asked to. */
  close(): Promise<void>;
}

/** How often the tailnet addresses are looked at again, as Tailscale may come up after the Agent. */
const ADDRESS_REFRESH_MS = 30_000;

/** The resident service. Only one runs per data home; a second start is refused. */
export async function startAgentService(options: {
  home: string;
  version: string;
  /** The window driver; by default the native one for this platform. */
  computerDriver?: ComputerDriver;
  /** Ends the process with this exit status after an update is put in place; by default updates only download. */
  restart?: (code: number) => void;
}): Promise<AgentService> {
  const address = controlAddress(options.home);
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const status: AgentStatus = {
    app: "formicand-agent",
    version: options.version,
    api: AGENT_API,
    features: [...AGENT_FEATURES],
    pid: process.pid,
    startedAt: new Date().toISOString(),
    home: options.home
  };
  const store = await openSecretStore(options.home);
  // Read from the keychain when first needed, not at every start.
  let identity: Promise<AgentIdentity> | undefined;
  const loadSelf = () =>
    (identity ??= loadIdentity(store).catch((error: unknown) => {
      identity = undefined;
      throw error;
    }));
  const pairing = new PairingCodes();
  const devices = new Devices(options.home);
  await devices.open();
  const brain = new Brain(options.home, store);
  await brain.open();
  const proposals = new Proposals(options.home, store);
  await proposals.open();
  const outputs = new Outputs(options.home);
  await outputs.open();
  const computer = openComputer(options.home, options.computerDriver);
  // The folder holding dist/agent: a checkout, or an installed copy's app folder.
  const appRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");
  const updater = new Updater({
    product: QUEEN,
    home: options.home,
    version: options.version,
    repository: githubRepository(
      JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as Parameters<
        typeof githubRepository
      >[0]
    ),
    installation: options.restart
      ? await detectInstallation({ product: QUEEN, appRoot, env: process.env, home: homedir() })
      : { kind: "manual", reason: "这个服务不能自己重启" },
    ...(process.env.FORMICAND_AGENT_RELEASES_URL === undefined
      ? {}
      : { releasesUrl: process.env.FORMICAND_AGENT_RELEASES_URL }),
    idle: () => {
      const brainNow = brain.status();
      return !brainNow.busy && brainNow.queued === 0;
    },
    restart: (code) => options.restart?.(code)
  });
  // Windows go back to the owner when a turn ends or the brain stops, as a Formicand Task's do when its run settles.
  brain.on("event", (event) => {
    if (event.type === "settled" || (event.type === "state" && event.state !== "ready"))
      computer.finishTask(BRAIN_TASK);
    if (event.type === "message" || event.type === "retry") outputs.began(event.id, event.at);
    if (event.type === "settled")
      outputs
        .settled(brain.history(), event.id, event.at)
        .catch((error: unknown) => console.error("[outputs] 没能记下这一轮的产出：", error));
  });
  // Paired devices' requests arrive on their links and are answered like local ones, within DEVICE_ROUTES.
  const remote = createServer();
  const link = new LinkServer({
    identity: loadSelf,
    devices,
    pairing,
    version: options.version,
    http: remote,
    port: linkPort(process.env)
  });
  const nodes = new Nodes(devices, link);
  const jobs = new NodeJobs(options.home, nodes, brain);
  await jobs.open();
  // A computer that comes back is asked at once what it finished meanwhile.
  link.on("presence", () => jobs.look());
  const deviceViews = () =>
    devices.list().map(({ publicKey: _key, reach: _reach, ...shown }) => ({
      ...shown,
      online: link.linkOf(shown.id) !== undefined
    }));
  const serve = serviceHandler({
    status,
    loadSelf,
    settings: { home: options.home, store, brain },
    pairing,
    devices,
    nodes,
    computer,
    brain,
    proposals,
    updater,
    link,
    deviceViews,
    jobs,
    outputs
  });
  remote.on("request", serve);
  const server = await listenControl(address, serve);
  await link.setAddresses([]);
  const refreshAddresses = () =>
    tailscaleName()
      .then((host) => link.setAddresses("name" in host ? host.addresses : []))
      .catch((error: unknown) => console.error("[link] 没能更新 Tailscale 地址：", error));
  void refreshAddresses();
  const addressTimer = setInterval(() => void refreshAddresses(), ADDRESS_REFRESH_MS);
  addressTimer.unref();
  // Only the copy that holds the socket clears an earlier update's leftovers and checks for new ones.
  try {
    await updater.open();
  } catch (error) {
    // An update problem must not keep the Agent from running; the log keeps it.
    console.error("[update] 更新模块没能准备好：", error);
  }
  void brain.start();
  jobs.start();
  return {
    status,
    async close() {
      clearInterval(addressTimer);
      link.close();
      remote.closeAllConnections();
      updater.close({ asked: true });
      computer.releaseSessions();
      await Promise.all([
        jobs.close(),
        brain.close().then(() => outputs.close()),
        closeControl(server, address)
      ]);
    }
  };
}
