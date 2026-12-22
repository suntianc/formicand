/**
 * The other computer this page is working in, or null for the one the window
 * is on. Its files, folders and applications are not here: what hands a path to
 * this computer's desktop asks this first, and `[data-local-only]` controls
 * hide by the root's `data-remote-computer` (computers.css).
 */
let remote = null;

export function setRemoteComputer(computer) {
  remote = computer;
  document.documentElement.toggleAttribute("data-remote-computer", Boolean(computer));
}
export const remoteComputer = () => remote;
