import { hostname } from "node:os";
import { dirname } from "node:path";
import { formicandDataPaths } from "./data-home.cjs";

const dist = (path) => import(new URL(`../dist/src/${path}`, import.meta.url).href);

/** Bind the dispatched Main to the slot reserved by the backend. */
export async function openMainCapacityGate({ cwd = process.cwd(), env = process.env } = {}) {
  const { readFormicandConfig } = await dist("runtime/config.js");
  let config;
  try {
    config = readFormicandConfig(cwd, env);
  } catch (error) {
    throw new Error(`外部 Maestro 配置无法读取：${error instanceof Error ? error.message : String(error)}`);
  }
  const { MainCapacityStore, mainCapacityStatePath } = await dist("storage/main-capacity-store.js");
  const { createMainCapacityLedger } = await dist("runtime/main-capacity.js");
  const { DEFAULT_MAIN_CAPACITY } = await dist("domain/main-capacity.js");
  const data = formicandDataPaths(env, config, cwd);
  const store = new MainCapacityStore(mainCapacityStatePath(dirname(data.globalIndex)));
  return createMainCapacityLedger({
    store,
    host: hostname(),
    settings: () => config.mainCapacity ?? DEFAULT_MAIN_CAPACITY
  });
}
