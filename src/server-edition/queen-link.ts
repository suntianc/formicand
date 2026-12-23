import { join } from "node:path";
import type { QueenLink } from "../dashboard/queen-link-routes.js";
import { createNodeServer, type NodeBackend } from "../kit/link/node-server.js";
import { createPairedDevice, isUnusable, type DeviceKeySeal } from "../kit/link/paired-device.js";

const PLAIN = "plain:";

/**
 * Without a login there may be no keychain to ask, so the key stays in the
 * record as it is, which only this user can read. Queen holds a server to
 * being worked in, so whoever reads it gets no further than this computer. A
 * key the desktop sealed cannot be read here, nor this one there.
 */
const fileKey: DeviceKeySeal = {
  seal: (secret) => Promise.resolve(PLAIN + secret),
  open: (kept) => Promise.resolve(kept.startsWith(PLAIN) ? kept.slice(PLAIN.length) : undefined)
};

/** The server edition's link to Queen, kept by its backend for as long as that runs. */
export function createQueenLink(options: { home: string; version: string; agentHome?: string }) {
  return (getBackend: () => NodeBackend | undefined): QueenLink => {
    const device = createPairedDevice({
      file: join(options.home, "personal-agent.json"),
      key: fileKey,
      version: options.version,
      kind: "server",
      node: createNodeServer({ getBackend }),
      agentHome: options.agentHome
    });

    /** Why the kept pairing can no longer be used, as after the desktop app made it. */
    async function problem(): Promise<string | null> {
      const state = await device.status();
      if (state.problem !== undefined) return state.problem;
      if (!state.device) return null;
      try {
        await device.identity();
        return null;
      } catch (error) {
        if (!isUnusable(error)) throw error;
        return (error as Error).message;
      }
    }

    /** Whether a Queen runs here; one that does not answer properly only means it is not offered. */
    async function localQueen(): Promise<boolean> {
      try {
        return (await device.local()).running;
      } catch (error) {
        console.warn("[queen-link] 没法确认这台机器上有没有 Queen：", (error as Error).message);
        return false;
      }
    }

    /** One pairing at a time: a second would set aside the record the first is putting back or replacing. */
    let pairing = false;

    return {
      start: () => device.start(),
      async status() {
        const { device: own, agent } = await device.status();
        return {
          device: own?.fingerprint ?? null,
          queen: agent && {
            fingerprint: agent.fingerprint,
            host: agent.host,
            port: agent.port,
            version: agent.version,
            connected: agent.connected,
            closed: agent.closed,
            failure: agent.failure
          },
          problem: await problem(),
          localQueen: !agent && (await localQueen())
        };
      },
      async pair(code, onPending, signal) {
        if (pairing) throw new Error("正在配对，请等这一次完成或先取消");
        pairing = true;
        let putBack: (() => Promise<void>) | undefined;
        const stop = () => device.cancelPairing();
        signal.addEventListener("abort", stop, { once: true });
        try {
          // What can no longer be used is set aside, and comes back when nothing takes its place: the
          // desktop app can still use the pairing it made.
          putBack = (await problem()) ? await device.setAside() : undefined;
          const { fingerprint: own } = await device.identity();
          signal.throwIfAborted();
          const paired =
            code === undefined
              ? await device.pairLocal()
              : await device.pair(code, ({ expiresAt, fingerprint }) =>
                  onPending({ expiresAt, device: own, queen: fingerprint })
                );
          return { queen: paired.fingerprint, version: paired.version };
        } catch (error) {
          await putBack?.();
          throw error;
        } finally {
          signal.removeEventListener("abort", stop);
          pairing = false;
        }
      },
      async unpair() {
        if (await problem()) {
          await device.reset();
          return { told: "never" };
        }
        const { removed } = await device.forget();
        return { told: removed ? "now" : "later" };
      },
      close: () => device.close()
    };
  };
}
