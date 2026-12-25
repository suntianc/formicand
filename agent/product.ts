import type { Product } from "../src/kit/install/versions.js";

/** Queen as her install command installs her. Her folder, service and packages keep the name she had first. */
export const QUEEN: Product = {
  id: "formicand-agent",
  command: "queen",
  oldCommand: "formicand-agent",
  label: "Queen",
  description: "Formicand Agent (personal Agent)",
  entry: "dist/agent/cli.js",
  homeVariable: "FORMICAND_AGENT_HOME",
  app: {
    label: "带窗口的 Queen",
    mac: "Formicand Queen.app",
    windows: {
      file: "Uninstall Formicand Agent.exe",
      key: "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FormicandAgent"
    }
  }
};
