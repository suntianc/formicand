import { test as base } from "@playwright/test";
import { fileURLToPath } from "node:url";
import bundledWeb from "../desktop/bundled-web.cjs";
import { fixtureBackend, fixtureFetch } from "../test/fixtures/backend-credentials.mjs";

export { fixtureRequest } from "../test/fixtures/backend-credentials.mjs";
export { expect } from "@playwright/test";

const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const preload = fileURLToPath(new URL("./renderer-preload.js", import.meta.url));

// Isolated renderer tests import source modules directly. The shipped shell
// bundles these same dependencies into app.js and its chunks at build time.
const sharedModules = new Map(
  ["tool-labels", "thinking-motion", "gravity", "local-day", "model-picker"].map((name) => {
    const path = `/scripts/browser-handoff/extension/${name}.js`;
    return [path, fileURLToPath(new URL(".." + path, import.meta.url))];
  })
);

sharedModules.set(
  "/src/kit/tool-text.js",
  fileURLToPath(new URL("../src/kit/tool-text.js", import.meta.url))
);

const authorizationGates = new WeakMap();

/** Pause the next host authorization for this page before a session is minted. */
export function holdRendererAuthorization(page) {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  authorizationGates.set(page, async () => {
    authorizationGates.delete(page);
    entered.resolve();
    await held.promise;
  });
  return { entered: entered.promise, release: held.resolve };
}

// Serve the desktop document inside this test browser context. The backend socket
// remains the real authenticated, API-only listener, including during restart.
export async function attachTestRenderer(context) {
  await context.exposeBinding("authorizeTestRenderer", async ({ frame, page }, input) => {
    const origin = new URL(frame.url()).origin;
    if (frame !== page.mainFrame() || !fixtureBackend(origin)) throw new Error("Unknown test renderer");
    await authorizationGates.get(page)?.();
    const response = await fixtureFetch(origin + "/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientName: input.clientName, protocolVersion: input.protocolVersion })
    });
    if (!response.ok) throw new Error(`Fixture authorization failed: ${response.status}`);
    return response.json();
  });
  await context.route("http://127.0.0.1:*/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!fixtureBackend(url.origin) || url.pathname.startsWith("/api/")) return route.fallback();
    if (url.pathname === "/renderer-preload.js")
      return route.fulfill({ path: preload, contentType: "text/javascript" });
    const shared = sharedModules.get(url.pathname);
    if (shared && request.resourceType() === "script")
      return route.fulfill({ path: shared, contentType: "text/javascript" });
    const serve = bundledWeb.createBundledWebHandler({
      root: webRoot,
      getOrigin: () => url.origin,
      fetch: () => new Response(null, { status: 404 })
    });
    const result = await serve(new Request(url, { method: request.method() }));
    const headers = Object.fromEntries(result.headers);
    let body = Buffer.from(await result.arrayBuffer());
    if (url.pathname === "/" && result.ok) {
      body = Buffer.from(
        body.toString().replace("<head>", '<head><script src="/renderer-preload.js"></script>')
      );
    }
    return route.fulfill({ status: result.status, headers, body });
  });
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await attachTestRenderer(context);
    await use(context);
  }
});
