import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";

/**
 * A real Dashboard serving the project data, sharing one request helper.
 *
 * `projectData` is left out unless a caller passes one, so these runs also
 * prove the default configuration.
 */
export async function startProjectDataDashboard(t, { config, projectData, ...options } = {}) {
  const dashboard = await startDashboard({
    defaultProject: false,
    ...options,
    config: { ...config, ...(projectData ? { projectData } : {}) }
  });
  deferCleanup(t, () => dashboard.stop());
  const request = async (path, body, method = "POST") => {
    const response = await fixtureFetch(`${dashboard.base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...dashboard, request };
}

/** A `projectData` configuration whose file is relative to the fixture's data root. */
export const projectDataConfig = () => ({
  engine: "sqlite",
  sqlite: { path: "project-data/ledger.sqlite" }
});
