/** Whether a process number currently exists. Only meaningful for this host. */
export function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM still proves the process exists; it belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
