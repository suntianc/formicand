/** Sender trust is checked by main before entering this host-only controller. */
function createComputerAccessController({ getBackend, openPermissionSettings }) {
  let intent = 0;
  return {
    /** The open connection is what lets this backend reach windows; closing it ends access. */
    async initialize(backend) {
      const version = ++intent;
      await backend.computer.connectWindows();
      if (version !== intent || backend !== getBackend()) await backend.computer.revoke();
    },
    async request(input) {
      const current = getBackend();
      if (!current) throw new Error("Computer Use 本地服务不可用");
      if (input?.operation === "permissions") {
        const permission = input.permission;
        if (!["screenRecording", "accessibility"].includes(permission)) throw new Error("无效系统权限请求");
        const version = intent;
        const granted = (status) =>
          status?.available === true &&
          status[permission] === true &&
          (permission !== "accessibility" || status.postEventAccess !== false);
        let status = await current.computer({ operation: "status" });
        if (version !== intent || current !== getBackend()) return { cancelled: true };
        if (!status?.available) throw new Error(status?.reason || "电脑操作不可用");
        if (granted(status)) return status;
        // Only this explicit button requests its named OS permission.
        await current.computer({ operation: "permissions", permission });
        if (version !== intent || current !== getBackend()) return { cancelled: true };
        status = await current.computer({ operation: "status" });
        if (version !== intent || current !== getBackend()) return { cancelled: true };
        if (!granted(status)) await openPermissionSettings?.(permission);
        return status;
      }
      if (["access", "status", "share", "release-sessions"].includes(input?.operation))
        return current.computer(input);
      throw new Error("无效窗口访问请求");
    }
  };
}
module.exports = { createComputerAccessController };
