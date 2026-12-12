import { execFile } from "node:child_process";
import { copyFile } from "node:fs/promises";
import { promisify } from "node:util";
import { getPath7za } from "app-builder-lib/out/toolsets/7zip.js";

// Work on the final, signed payload. Removing members from electron-builder's
// non-solid 7z copies the compressed streams without re-encoding the binaries.
const [archive, runtime, resources] = process.argv.slice(2);
const sevenZip = await getPath7za();
const exec = promisify(execFile);
async function partition(output, ...membersToRemove) {
  await copyFile(archive, output);
  await exec(sevenZip, ["d", "-t7z", output, ...membersToRemove], { windowsHide: true });
}

// Split only at the root so the two extractors never write the same directory.
await Promise.all([partition(runtime, "resources"), partition(resources, "*", "-x!resources")]);
