import { flushDisk } from "../platform/copied-files.js";
import { compareFolders, copyFolder } from "./folder-copy.js";

/**
 * Copies the data folder for the desktop app, which shows how far it is: one
 * line of JSON at a time, `{bytes}` while copying and `{done}` or `{error}`
 * last. It ends with the app that started it, so two never write to one place.
 */
export type CopyLine =
  { bytes: number } | { done: true } | { error: { message: string; code?: string; path?: string } };

const REPORT_MS = 200;
const { from, to, skip } = JSON.parse(process.argv[2]) as { from: string; to: string; skip: string[] };
const say = (line: CopyLine) => process.stdout.write(`${JSON.stringify(line)}\n`);

// Electron would show an `.asar` file an Agent downloaded as a folder.
Object.assign(process, { noAsar: true });
process.stdin.once("end", () => process.exit(1)).resume();

let bytes = 0;
const reporting = setInterval(() => say({ bytes }), REPORT_MS);
try {
  const left = { skip: new Set(skip) };
  await copyFolder(from, to, {
    ...left,
    onBytes(size) {
      bytes += size;
    }
  });
  await compareFolders(from, to, left);
  // The original is deleted later on the word of this copy, so it has to be on the disk by then.
  await flushDisk(to);
  say({ bytes });
  say({ done: true });
} catch (error) {
  const { message, code, path } = error as NodeJS.ErrnoException;
  say({ error: { message, code, path } });
} finally {
  clearInterval(reporting);
  process.stdin.pause();
}
