import { test as base } from "@playwright/test";
import { fileURLToPath } from "node:url";
import bundledWeb from "../desktop/bundled-web.cjs";
import { fixtureBackend, fixtureFetch, fixtureHeaders } from "../test/fixtures/backend-credentials.mjs";

export { fixtureRequest } from "../test/fixtures/backend-credentials.mjs";
export { expect, _electron } from "@playwright/test";

const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const preload = fileURLToPath(new URL("./renderer-preload.js", import.meta.url));

// Serve the desktop document inside this test browser context. The backend socket
// remains the real authenticated, API-only listener, including during restart.
export async function attachTestRenderer(context) {
  await context.exposeBinding("authorizeTestRenderer", async ({ frame, page }, input) => {
    const origin = new URL(frame.url()).origin;
    if (frame !== page.mainFrame() || !fixtureBackend(origin)) throw new Error("Unknown test renderer");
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
    const target = fixtureBackend(url.origin);
    if (!target) return route.fallback();
    if (url.pathname.startsWith("/api/")) {
      const headers = request.headers();
      if (
        url.pathname === "/api/session" &&
        request.method() === "POST" &&
        target.trustedOrigins.includes(headers.origin) &&
        fixtureBackend(headers.origin)
      ) {
        const response = await route.fetch({ headers: fixtureHeaders(url, headers), maxRedirects: 0 });
        try {
          await route.fulfill({ response });
        } finally {
          await response.dispose();
        }
        return;
      }
      return route.fallback();
    }
    if (url.pathname === "/renderer-preload.js")
      return route.fulfill({ path: preload, contentType: "text/javascript" });
    const serve = bundledWeb.createBundledWebHandler({
      root: webRoot,
      getOrigin: () => url.origin,
      fetch: () => new Response(null, { status: 404 })
    });
    const result = await serve(new Request(url, { method: request.method() }));
    const headers = Object.fromEntries(result.headers);
    let body = Buffer.from(await result.arrayBuffer());
    if (url.pathname === "/" && result.ok) {
      if (target.trustedOrigins.length)
        await context.grantPermissions(["local-network-access"], { origin: url.origin });
      body = Buffer.from(
        body.toString().replace("<head>", '<head><script src="/renderer-preload.js"></script>')
      );
      if (target.trustedOrigins.length)
        headers["content-security-policy"] = headers["content-security-policy"].replace(
          "connect-src 'self'",
          ["connect-src 'self'", ...target.trustedOrigins].join(" ")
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
