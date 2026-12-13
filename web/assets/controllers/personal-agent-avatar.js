import { escapeHtml as esc } from "../ui/html.js";
import { PORTRAITS } from "../agent-names.js";

// Keep Queen's existing wire IDs so a new desktop can still pair with an older host.
export const AVATAR_PRESETS = ["queen", ...PORTRAITS.map((_, i) => `ant-${String(i + 1).padStart(2, "0")}`)];

export function selectedAvatar(profile) {
  const id = profile?.avatar;
  if (id === "image" && profile.image) return "image";
  // Older devices also offered 10–15. Resolve them for display without rewriting the saved profile.
  if (/^ant-1[0-5]$/.test(id)) return AVATAR_PRESETS[1 + ((Number(id.slice(4)) - 1) % PORTRAITS.length)];
  return AVATAR_PRESETS.includes(id) ? id : "queen";
}

export function presetSources(preset) {
  const portrait = PORTRAITS[AVATAR_PRESETS.indexOf(preset) - 1];
  const src = portrait ? `/assets/brand/agents/${portrait}.webp` : "/assets/brand/queen.webp";
  return { light: src, dark: src };
}

export function avatarSources(profile) {
  const id = selectedAvatar(profile);
  if (id === "image") return { light: profile.image, dark: profile.image };
  return presetSources(id);
}

/** The avatar as the sidebar and settings draw it: a picture that follows the theme. */
export function avatarMarkup(sources, className = "") {
  return `<span class="agent-avatar${className ? ` ${esc(className)}` : ""}" aria-hidden="true" style="--avatar-light: url(&quot;${esc(sources.light)}&quot;); --avatar-dark: url(&quot;${esc(sources.dark)}&quot;)"></span>`;
}
