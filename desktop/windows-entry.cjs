// This entry stays in the base NSIS installation across code-only updates.
require("./windows-release-state.cjs").boot(require("electron").app);
