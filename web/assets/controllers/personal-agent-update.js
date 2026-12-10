import { ui } from "../ui/language.js";

/** How long an upgrade may keep the Agent away before the page stops waiting for it. */
export const UPGRADE_WAIT_MS = 10 * 60_000;

function percent(progress) {
  if (!progress?.total) return "";
  return ` · ${Math.min(100, Math.floor((progress.received / progress.total) * 100))}%`;
}

/** One line on where the Agent's updates stand; empty when there is nothing to say. */
export function updateNote(update) {
  if (!update) return "";
  const target = update.latest?.version ?? "";
  if (update.state === "downloading") return ui`正在下载 ${target}` + percent(update.progress);
  if (update.state === "installing") return ui`正在换上 ${target}`;
  if (update.state === "ready") return update.auto ? ui`${target} 已下载，空闲时换上` : ui`${target} 已下载`;
  if (update.error) return update.error;
  if (update.state === "checking") return ui("正在检查更新");
  if (update.latest) return ui`有新版本 ${target}`;
  if (update.checkedAt) return ui("已是最新版本");
  return "";
}

/**
 * Whether the owner should be asked: a newer version the Agent will not put in
 * place on its own, because automatic upgrades are off or this copy cannot
 * replace itself.
 */
export function asksToUpgrade(update) {
  if (!update?.latest) return false;
  if (update.state === "downloading" || update.state === "installing") return false;
  return !(update.auto && update.automatic);
}

/** Whether the upgrade button can do anything for this copy. */
export function canUpgrade(update) {
  return Boolean(
    update?.latest && update.automatic && update.state !== "downloading" && update.state !== "installing"
  );
}

/**
 * What became of an upgrade, once the Agent answers again: done when it runs
 * another version, failed when it came back on the same one or says it failed,
 * null while it may still be on its way.
 */
export function upgradeOutcome(upgrading, agentStatus, update) {
  if (!upgrading || !agentStatus) return null;
  if (agentStatus.version !== upgrading.from) return { done: true, version: agentStatus.version };
  if (update?.state === "failed" || upgrading.lost)
    return { done: false, reason: update?.error ?? ui("personal Agent 重启后还是原来的版本") };
  return null;
}
