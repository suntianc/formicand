const { createComputerAccessController } = require("./computer-access.cjs");

/** Serialize target changes against in-flight trusted Computer Use actions. */
function createComputerTargetCoordinator({ openPermissionSettings }) {
  let current;
  let pending = 0;
  let transition;
  let navigationRelease;
  const makeTarget = (home, backend) => {
    const target = { home, backend, ready: false, error: undefined };
    target.controller = createComputerAccessController({
      getBackend: () => (current === target ? backend : undefined),
      openPermissionSettings
    });
    return target;
  };
  const initialize = async (target) => {
    if (!target.initializing)
      target.initializing = (async () => {
        try {
          await target.controller.initialize(target.backend);
          target.ready = true;
          target.error = undefined;
          return { ok: true };
        } catch (error) {
          target.ready = false;
          target.error = error instanceof Error ? error.message : String(error);
          return { ok: false, error: target.error };
        } finally {
          target.initializing = undefined;
        }
      })();
    return target.initializing;
  };
  return {
    /** `stopped`: the old backend's process has ended, and its sessions with it, so none can be released. */
    async beginSwitch({ waitForNavigationRelease = false, stopped = false } = {}) {
      if (waitForNavigationRelease && navigationRelease) {
        try {
          await navigationRelease;
          // eslint-disable-next-line no-restricted-syntax -- navigationRelease rejects when the previous release-sessions call failed; beginSwitch retries the release right below
        } catch {
          // The switch below retries release before changing the target.
        }
      }
      if (transition || pending) throw new Error("窗口访问操作正在进行，请稍后切换后端");
      const change = { old: current };
      transition = change;
      try {
        await change.old?.initializing;
        if (change.old?.ready && !stopped) {
          await change.old.controller.request({ operation: "release-sessions" });
          await change.old.backend.computer.revoke?.();
        }
      } catch (error) {
        transition = undefined;
        throw error;
      }
    },
    async activate(home, backend) {
      if (!transition) throw new Error("窗口访问后端切换未开始");
      const target = makeTarget(home, backend);
      // Selection has committed. Keep B as the observable target even if it
      // cannot connect, so the UI never falls back to A's controls.
      current = target;
      return initialize(target);
    },
    invalidateStopped(backendId, pid) {
      if (!transition) throw new Error("窗口访问后端切换未开始");
      if (current?.backend.backendId === backendId && current.backend.pid === pid) current = undefined;
    },
    endSwitch() {
      if (!transition) return;
      const change = transition;
      transition = undefined;
      if (current && current === change.old) {
        current.ready = false;
        void initialize(current);
      }
    },
    async request(input) {
      if (transition) throw new Error("后端正在切换，请稍后重试窗口访问");
      const target = current;
      if (!target) throw new Error("窗口访问后端不可用");
      pending++;
      try {
        if (!target.ready) {
          const state = await initialize(target);
          if (!state.ok) throw new Error(state.error);
        }
        return await target.controller.request(input);
      } finally {
        pending--;
      }
    },
    async releaseForNavigation() {
      if (navigationRelease) return navigationRelease;
      if (transition || !current?.ready) return;
      const release = this.request({ operation: "release-sessions" });
      navigationRelease = release;
      try {
        return await release;
      } finally {
        if (navigationRelease === release) navigationRelease = undefined;
      }
    },
    async dispose() {
      await current?.initializing;
      try {
        await this.releaseForNavigation();
      } finally {
        await current?.backend.computer.revoke?.();
      }
    },
    status() {
      return current
        ? {
            home: current.home,
            backendId: current.backend.backendId,
            ready: current.ready,
            error: current.error
          }
        : { ready: false };
    }
  };
}
module.exports = { createComputerTargetCoordinator };
