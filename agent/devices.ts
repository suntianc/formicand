import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DeviceKind } from "../src/kit/link/link.js";
import { keyFingerprint } from "../src/kit/link/noise.js";
import { replaceFile } from "../src/kit/replace-file.js";

/** A device the owner allowed to connect. Its key is what it proves on every connection. */
export interface Device {
  /** The fingerprint of its key, which also names it. */
  id: string;
  name: string;
  /** The raw X25519 public key, base64url. */
  publicKey: string;
  pairedAt: string;
  lastSeenAt: string;
  /** What the owner let it in as; what it says later changes nothing. */
  kind?: DeviceKind;
  /** Where it last said the owner's other computers reach it; a null host is this machine. */
  reach?: { host: string | null; port: number };
}

function isReach(value: unknown): boolean {
  const { host, port } = (value ?? {}) as Record<string, unknown>;
  return (host === null || typeof host === "string") && Number.isInteger(port);
}

function isDevice(value: unknown): value is Device {
  if (typeof value !== "object" || value === null) return false;
  const device = value as Record<string, unknown>;
  return (
    ["id", "name", "publicKey", "pairedAt", "lastSeenAt"].every(
      (field) => typeof device[field] === "string"
    ) &&
    (device.kind === undefined || device.kind === "server") &&
    (device.reach === undefined || isReach(device.reach))
  );
}

/**
 * The paired devices, kept in `devices.json` in the data home. It holds only
 * public keys, so a copy of it lets no one pose as a device.
 */
export class Devices {
  private devices: Device[] = [];
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(home: string) {
    this.file = join(home, "devices.json");
  }

  async open() {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const saved = JSON.parse(text) as { devices?: unknown };
    if (!Array.isArray(saved.devices) || !saved.devices.every(isDevice))
      throw new Error(`已配对设备的记录损坏：${this.file}`);
    this.devices = saved.devices;
  }

  /**
   * Writes run one after another, each taking the list as it is when its turn
   * comes, so a slower write never puts back what a later change removed.
   */
  private save(): Promise<void> {
    const write = () =>
      replaceFile(this.file, `${JSON.stringify({ devices: this.devices }, null, 2)}\n`, { mode: 0o600 });
    const run = this.writing.then(write, write);
    this.writing = run;
    return run;
  }

  list(): Device[] {
    return this.devices.map((device) => ({ ...device }));
  }

  byKey(publicKey: Buffer): Device | undefined {
    const key = publicKey.toString("base64url");
    return this.devices.find((device) => device.publicKey === key);
  }

  /** Pair a device, or rename it if its key is already here, which leaves its kind as it was. */
  async add(publicKey: Buffer, name: string, kind?: DeviceKind, now = new Date()): Promise<Device> {
    const at = now.toISOString();
    const existing = this.byKey(publicKey);
    const device: Device = existing
      ? { ...existing, name, lastSeenAt: at }
      : {
          id: keyFingerprint(publicKey),
          name,
          publicKey: publicKey.toString("base64url"),
          pairedAt: at,
          lastSeenAt: at,
          ...(kind === undefined ? {} : { kind })
        };
    this.devices = [...this.devices.filter((other) => other.id !== device.id), device];
    await this.save();
    return { ...device };
  }

  async seen(id: string, now = new Date()) {
    const device = this.devices.find((other) => other.id === id);
    if (!device) return;
    device.lastSeenAt = now.toISOString();
    await this.save();
  }

  /** Remember where a device is reached; whether that is news. */
  async reachedAt(id: string, reach: { host: string | null; port: number }): Promise<boolean> {
    const device = this.devices.find((other) => other.id === id);
    if (!device || (device.reach?.host === reach.host && device.reach.port === reach.port)) return false;
    device.reach = reach;
    await this.save();
    return true;
  }

  /** Forget a device; whether it was here. */
  async remove(id: string): Promise<boolean> {
    const device = this.devices.find((other) => other.id === id);
    if (!device) return false;
    this.devices = this.devices.filter((other) => other.id !== id);
    try {
      await this.save();
    } catch (error) {
      // It would be back after a restart, so it is still here and can be removed again.
      if (!this.devices.some((other) => other.id === id)) this.devices = [...this.devices, device];
      throw error;
    }
    return true;
  }
}
