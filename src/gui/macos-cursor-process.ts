import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ComputerWindow } from "./computer-use.js";

export type CursorLocation =
  | { target: ComputerWindow }
  | { x: number; y: number; label: string }
  | { bounds: { left: number; top: number; width: number; height: number }; browser: string }
  | { island: { application: string; mode: "observe" | "control" } };

/**
 * The display helper blocks on stdin between updates. Closing the owner pipe removes its panels.
 * It draws the Agent cursor and the island; a press on the island arrives as a stop event.
 */
export class MacCursorProcess {
  private child?: ReturnType<typeof spawn>;
  onUserStop?: () => void;
  constructor(private readonly executable: string) {}
  show(location: CursorLocation) {
    let child = this.child;
    if (!child) {
      child = spawn(this.executable, ["--cursor-host"], { stdio: ["pipe", "pipe", "ignore"] });
      this.child = child;
      if (child.stdout)
        createInterface({ input: child.stdout }).on("line", (line) => {
          if (line === '{"event":"user_stop"}' && this.child === child) this.onUserStop?.();
        });
      child.once("close", () => {
        if (this.child === child) this.child = undefined;
      });
      child.on("error", (error) => process.stderr.write("Formicand cursor: " + error.message + "\n"));
      child.stdin?.on("error", () => {
        /* An exiting display process closes the pipe before its close event. */
      });
    }
    child.stdin?.write(JSON.stringify(location) + "\n");
  }
  close() {
    this.child?.stdin?.end();
    this.child = undefined;
  }
}
