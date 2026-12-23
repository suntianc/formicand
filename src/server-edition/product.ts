import type { Product } from "../kit/install/versions.js";

/** The server edition as its install command installs it. */
export const SERVER: Product = {
  id: "formicand-server",
  command: "formicand",
  label: "Formicand",
  description: "Formicand (server edition)",
  entry: "dist/src/cli/server.js",
  homeVariable: "FORMICAND_HOME",
  leavesWork: true,
  app: { label: "桌面版 Formicand", mac: "Formicand.app", windows: "Programs\\Formicand\\Formicand.exe" }
};
