import { remoteComputer } from "./remote-computer.js";

/** Match local drive paths independently of the system hosting the renderer. */
export const isDrivePath = (path) => /^[a-z]:[\\/]/i.test(path);

export function normalizeDrivePath(path) {
  return isDrivePath(path) ? path[0].toUpperCase() + path.slice(1).replaceAll("\\", "/") : path;
}

/** Whether this window runs on Windows. */
export function isWindowsHost(doc = globalThis.document) {
  const view = doc?.defaultView;
  const platform =
    doc?.documentElement?.dataset?.desktopPlatform ||
    view?.formicandDesktop?.capabilities?.platform ||
    view?.navigator?.userAgentData?.platform ||
    // eslint-disable-next-line no-restricted-syntax -- browsers on Windows without UA Client Hints report the system only through navigator.platform.
    view?.navigator?.platform ||
    "";
  return /^win/i.test(platform);
}

/** Whether the computer the page works in runs Windows, whose files have drive paths. */
export function isWindowsBackend(doc) {
  const remote = remoteComputer();
  return remote ? remote.system === "windows" : isWindowsHost(doc);
}
