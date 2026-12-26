/**
 * The version of the routes a paired device asks the Agent over its link.
 * It goes up when a route changes in a way the other side's older copy cannot
 * follow; a device and an Agent with different versions only show which one
 * to upgrade. `GET /status` and the `/update` routes keep their shape across
 * versions, so the older side can always be told so and upgraded.
 *
 * The desktop page keeps the same number as `CLIENT_API` in
 * web/assets/controllers/personal-agent-client.js; a test holds them equal.
 */
export const AGENT_API = 1;

/**
 * The version of the routes a Formicand answers when its Agent asks over the
 * link (`/node/…`, served by the backend's node routes). A device says it in
 * its hello; an Agent on another version only shows which side to upgrade.
 */
export const NODE_API = 1;

/**
 * What an Agent of this version offers a device, beyond the routes every
 * version has. A device hides what its Agent does not list, so a feature can
 * be added without a new `AGENT_API`.
 */
export const AGENT_FEATURES = [
  "chat",
  "files",
  "attachment-reader",
  "tool-images",
  "archive-download",
  "local-references",
  "proposals",
  "model",
  "model-list",
  "devices",
  "update",
  "local-join",
  "profile",
  "memory",
  "retry",
  "thinking",
  "search",
  "device-resources",
  "directory",
  "jobs",
  "outputs",
  "servers",
  "device-names"
] as const;

export type AgentFeature = (typeof AGENT_FEATURES)[number];
