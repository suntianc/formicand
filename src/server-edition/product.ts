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
  app: {
    label: "桌面版 Formicand",
    mac: "Formicand.app",
    // The GUID its installer registers it under; see electron-builder.win.cjs.
    windows: { file: "Formicand.exe", key: "Software\\e88ba375-94c2-5647-b445-ab06e801cd19" }
  }
};
