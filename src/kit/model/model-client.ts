import { createRequire } from "node:module";

export type ModelClient = "Formicand" | "Formicand-Queen";

// Both apps ship dist/src/kit/model under their own package root. In development they share one.
const load = createRequire(import.meta.url);

export function modelUserAgent(client: ModelClient = "Formicand"): string {
  const { version } = load("../../../../package.json") as { version: string };
  return `${client}/${version}`;
}
