import { escapeHtml as esc } from "../ui/html.js";

/** The avatars Queen can wear by name, as `agent/profile.ts` lists them; "queen" is the default. */
export const AVATAR_PRESETS = [
  "queen",
  ...Array.from({ length: 15 }, (_, index) => `ant-${String(index + 1).padStart(2, "0")}`)
];

/** The light and dark pictures of a preset; the ants are the delegates' set without their backgrounds. */
export function presetSources(preset) {
  if (preset === "queen")
    return { light: "/assets/brand/queen-avatar-light.webp", dark: "/assets/brand/queen-avatar-dark.webp" };
  return {
    light: `/assets/brand/agents/plain/${preset}-light.webp`,
    dark: `/assets/brand/agents/plain/${preset}-dark.webp`
  };
}

/** What the profile shows: its uploaded picture in both themes, or its preset. */
export function avatarSources(profile) {
  if (profile?.avatar === "image" && profile.image) return { light: profile.image, dark: profile.image };
  return presetSources(AVATAR_PRESETS.includes(profile?.avatar) ? profile.avatar : "queen");
}

/** The avatar as the sidebar and settings draw it: a picture that follows the theme. */
export function avatarMarkup(sources, className = "") {
  return `<span class="agent-avatar${className ? ` ${esc(className)}` : ""}" aria-hidden="true" style="--avatar-light: url(&quot;${esc(sources.light)}&quot;); --avatar-dark: url(&quot;${esc(sources.dark)}&quot;)"></span>`;
}
