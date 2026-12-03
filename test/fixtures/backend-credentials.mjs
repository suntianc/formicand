import { randomBytes } from "node:crypto";

// Only origins belonging to a live fixture in this process may receive a credential.
const backends = new Map();

export function registerFixtureBackend(origin, token = randomBytes(32).toString("hex"), trustedOrigins = "") {
  backends.set(origin, { token, trustedOrigins: trustedOrigins.split(",").filter(Boolean) });
  return token;
}

export function forgetFixtureBackend(origin) {
  backends.delete(origin);
}

export function fixtureBackend(origin) {
  return backends.get(origin);
}

export function fixtureHeaders(url, supplied) {
  const target = new URL(url);
  const backend = backends.get(target.origin);
  if (!backend || !target.pathname.startsWith("/api/")) return;
  const headers = new Headers(supplied);
  if (!["x-formicand-token", "authorization", "cookie"].some((name) => headers.has(name)))
    headers.set("x-formicand-token", backend.token);
  return Object.fromEntries(headers);
}

export function fixtureFetch(url, options = {}) {
  const headers = fixtureHeaders(url, options.headers);
  return headers ? fetch(url, { ...options, headers, redirect: "manual" }) : fetch(url, options);
}

export function fixtureRequest(page, method, url, options = {}) {
  const headers = fixtureHeaders(url, options.headers);
  return page.request[method](url, headers ? { ...options, headers, maxRedirects: 0 } : options);
}
