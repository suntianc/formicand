import { RequestInputError } from "../kit/request-input-error.js";
import { existsSync } from "node:fs";
import { atomicWrite } from "../storage/atomic-file.js";
import { formicandConfigPath, readFormicandConfig, type FormicandConfig } from "../runtime/config.js";
import {
  changedKeyServices,
  clearedKeyFields,
  publicWebSearchStatus,
  saveWebSearchConfig,
  webSearchRestFile
} from "../runtime/web-search-config.js";
import { restBook } from "../kit/web/service-rest.js";
import { withFileLock } from "../storage/file-lock.js";
import {
  applyHostCredentials,
  hasHostCredentials,
  HostCredentialStore,
  hostCredentialsPath,
  mergeHostCredentials,
  takeHostCredentials,
  withoutSearchKeys
} from "../security/host-credentials.js";

/** The host stores the search keys privately and never returns them. */
export function createWebSearchSettings(
  root: string,
  config: FormicandConfig,
  active: () => Promise<boolean>,
  options: { credentialsPath?: string } = {}
) {
  const path = formicandConfigPath(root);
  const store = new HostCredentialStore(options.credentialsPath ?? hostCredentialsPath(path));
  if (!store.error) applyHostCredentials(config, store.value);
  const status = () => ({
    ...publicWebSearchStatus(config),
    ...(store.error ? { credentialError: store.error } : {})
  });
  return {
    status,
    async save(input: Record<string, unknown>) {
      // Only a turn that is producing an answer holds the provider; a resident
      // Main between turns reads the next search configuration when it starts.
      if (await active()) throw new RequestInputError("请先停止运行中的任务，再修改联网搜索设置");
      if (status().managedByEnvironment)
        throw new RequestInputError("联网搜索由启动环境管理，请在启动配置中修改");
      await withFileLock(path, async () => {
        store.reload();
        if (store.error) throw new Error(store.error);
        const previous = existsSync(path) ? readFormicandConfig(root, { FORMICAND_CONFIG: path }) : config;
        applyHostCredentials(previous, store.value);
        const next = saveWebSearchConfig(previous, input);
        const persisted = structuredClone(next);
        const extracted = takeHostCredentials(persisted);
        // An explicit clear removes the stored key instead of retaining it for a later re-enable.
        const cleared = clearedKeyFields(input);
        const credentials = withoutSearchKeys(mergeHostCredentials(store.value, extracted), cleared);
        if (hasHostCredentials(credentials) || (cleared.length && existsSync(store.path)))
          await store.write(credentials);
        await atomicWrite(path, JSON.stringify(persisted, null, 2) + "\n", { mode: 0o600 });
        for (const field of cleared) delete config.webSearch?.[field];
        Object.assign(config, persisted);
        applyHostCredentials(config, credentials);
      });
      // A new key or a service turned back on deserves a fresh try, even if it was resting.
      restBook(webSearchRestFile()).clear(changedKeyServices(input));
      return status();
    }
  };
}
