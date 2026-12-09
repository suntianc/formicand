import type { ComputerDriver, ComputerUse } from "../kit/computer/computer-use.js";
import { HttpError } from "./http.js";

export function createComputerHostRequest(computer: ComputerUse, driver: () => ComputerDriver) {
  return async function computerHostRequest(value: unknown, signal?: AbortSignal) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new HttpError(400, "无效 Computer Use 请求");
    const input = value as Record<string, unknown>;
    const exact = (...keys: string[]) => Object.keys(input).every((key) => keys.includes(key));
    if (input.operation === "share" && exact("operation")) return computer.pickShare();
    if (input.operation === "release-sessions" && exact("operation")) {
      computer.releaseSessions();
      return null;
    }
    if (input.operation === "access" && exact("operation")) return computer.access();
    if (input.operation === "status" && exact("operation")) return computer.status(signal);
    if (input.operation === "permissions") {
      if (
        !exact("operation", "permission") ||
        (input.permission !== "screenRecording" && input.permission !== "accessibility")
      )
        throw new HttpError(400, "无效系统权限请求");
      return (
        driver().requestPermissions?.(input.permission) ??
        Promise.reject(new HttpError(503, "当前驱动不支持系统权限请求"))
      );
    }
    throw new HttpError(400, "无效 Computer Use 请求");
  };
}
