const { execFile } = require("node:child_process");
const { realpathSync } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");

/**
 * Where the data folder may be moved.
 *
 * It holds databases, private keys and links, and Formicand cannot start
 * without it, so it only goes to a disk that stays with the computer, keeps
 * permissions and links, and that nothing else synchronizes or deletes.
 */

/** A disk that no longer answers must not leave the person waiting for ever. */
const run = (file, args, options) => promisify(execFile)(file, args, { timeout: 30_000, ...options });
/** What the folder is called there; the second when another folder has the first. */
const NAMES = ["Formicand", "Formicand Data"];
/** Disk formats that keep links and permissions under each system. */
const FORMATS = {
  darwin: ["apfs", "hfs"],
  win32: ["ntfs", "refs"],
  linux: ["ext4", "ext3", "xfs", "btrfs", "zfs", "f2fs"]
};
const NETWORK = /^(?:nfs|cifs|smb|fuse\.|9p|afs|ceph|gluster|davfs)/;
/** Room left over after the move, for Formicand to go on working. */
const SPARE_BYTES = 512 * 1024 * 1024;

/** Why a folder cannot take the data; the page words `reason`. */
class UnsuitablePlace extends Error {
  constructor(reason, detail) {
    super(`Data cannot move there: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

function contains(folder, file) {
  const inside = path.relative(folder, file);
  return inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
}

/** @returns {Promise<{ network?: boolean, removable?: boolean, format?: string }>} */
async function diskOf(folder, platform = process.platform) {
  if (platform === "darwin") {
    const { stdout } = await run("/bin/df", ["-P", folder]);
    const device = stdout.trim().split("\n").at(-1).split(/\s+/)[0];
    if (!device.startsWith("/dev/")) return { network: true };
    const { stdout: info } = await run("/usr/sbin/diskutil", ["info", "-plist", device]);
    return {
      removable: /<key>RemovableMedia<\/key>\s*<true\/>/.test(info),
      format: /<key>FilesystemType<\/key>\s*<string>([^<]*)</.exec(info)?.[1]
    };
  }
  if (platform === "win32") {
    const { root } = path.parse(folder);
    if (root.startsWith("\\\\")) return { network: true };
    // Another disk mounted in a folder of this one; Windows only tells about the outer disk by path.
    if ((await fs.stat(root)).dev !== (await fs.stat(folder)).dev) return {};
    const script =
      "$d = [IO.DriveInfo]::new($env:FORMICAND_DRIVE); [Console]::Out.Write($d.DriveType.ToString() + '|' + $d.DriveFormat)";
    const [type, format] = (await powershell(script, { FORMICAND_DRIVE: root })).split("|");
    return { network: type === "Network", removable: type === "Removable", format };
  }
  const { stdout } = await run("findmnt", ["-J", "-T", folder, "-o", "FSTYPE,SOURCE"]);
  const [{ fstype, source }] = JSON.parse(stdout).filesystems;
  if (NETWORK.test(fstype)) return { network: true };
  // Btrfs names the subvolume behind its device.
  const device = source.replace(/\[.*$/, "");
  // With what lies below it: an encrypted volume is not removable, but the stick it is on is.
  const below = device.startsWith("/dev/")
    ? await run("lsblk", ["-nso", "RM", device]).catch((error) => {
        console.warn("没能查到磁盘是否可移除", device, error.message);
        return { stdout: "" };
      })
    : { stdout: "" };
  return { removable: /^\s*1\s*$/m.test(below.stdout), format: fstype };
}

async function powershell(script, env) {
  const { stdout } = await run(
    path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`],
    { env: { ...process.env, ...env }, windowsHide: true }
  );
  return stdout.trim();
}

/** Folders another program copies elsewhere or replaces files in while a database is open. */
function synchronized(folder, env = process.env) {
  const services = [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial].filter(Boolean);
  if (services.some((service) => contains(realFolder(service), folder))) return true;
  return (
    /[\\/]Library[\\/](?:Mobile Documents|CloudStorage)(?:[\\/]|$)/.test(folder) ||
    folder
      .split(path.sep)
      .some((name) => /^(?:dropbox|icloud ?drive|google ?drive|onedrive)(?: - .+)?$/i.test(name))
  );
}
function realFolder(folder) {
  try {
    return realpathSync(folder);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return path.resolve(folder);
    throw error;
  }
}

/** What is at `file`, a link itself and not what it leads to; undefined when nothing is. */
async function lookAt(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** The files macOS leaves in a folder that was only looked at do not count. */
const isEmpty = async (folder) => (await fs.readdir(folder)).every((name) => name === ".DS_Store");

/** Whether a folder can be made in `folder`; on Windows and on some disks only trying tells. */
async function takesFolders(folder) {
  try {
    await fs.rmdir(await fs.mkdtemp(path.join(folder, ".formicand-")));
    return true;
  } catch (error) {
    if (["EACCES", "EPERM", "EROFS"].includes(error.code)) return false;
    throw error;
  }
}

/** Where in the chosen folder the data goes: the folder itself when it is new, or a named one in it. */
async function placeIn(folder, from) {
  const outer = path.dirname(folder);
  const ownsDisk = outer === folder || (await fs.stat(outer)).dev !== (await fs.stat(folder)).dev;
  if (!ownsDisk && (await isEmpty(folder)) && (await takesFolders(outer))) return folder;
  for (const name of NAMES) {
    const place = path.join(folder, name);
    const found = await lookAt(place);
    if (!found) return place;
    if (found.isDirectory()) {
      if ((await fs.realpath(place)) === from) throw new UnsuitablePlace("same");
      if (await isEmpty(place)) return place;
    } else if (found.isSymbolicLink() && (await leadsTo(place, from))) return place;
  }
  throw new UnsuitablePlace("taken");
}

/** Whether both paths end at one folder that is there. */
async function leadsTo(file, place) {
  try {
    return (await fs.realpath(file)) === (await fs.realpath(place));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

/** The folder beside the data that a move works in, and deletes when it is over. */
const sideOf = (home) => `${path.resolve(home)}.move`;

/**
 * The full path the data goes to when the person chose the folder `picked`.
 * `programs`: folders an update or an uninstall empties. `bytes`: what the
 * data takes, when that is known.
 */
async function dataTarget(picked, { home, programs = [], bytes = 0, inspect = diskOf }) {
  const from = await fs.realpath(home);
  const folder = await fs.realpath(picked);
  if (folder === from) throw new UnsuitablePlace("same");
  if (contains(from, folder)) throw new UnsuitablePlace("inside");
  // What a move keeps beside the data is deleted at its end.
  if (contains(realFolder(sideOf(home)), folder)) throw new UnsuitablePlace("inside");
  for (const program of programs)
    if (contains(await fs.realpath(program), folder)) throw new UnsuitablePlace("program");
  if (synchronized(folder)) throw new UnsuitablePlace("synchronized");
  const target = await placeIn(folder, from);
  if (!(await takesFolders(path.dirname(target)))) throw new UnsuitablePlace("readonly");
  // On the same disk the folder is only renamed.
  if ((await fs.stat(from)).dev === (await fs.stat(folder)).dev) return target;
  const disk = await inspect(folder);
  if (disk.network) throw new UnsuitablePlace("network");
  if (disk.removable) throw new UnsuitablePlace("removable");
  if (!FORMATS[process.platform]?.includes(disk.format?.toLowerCase()))
    throw new UnsuitablePlace("format", disk.format);
  const { bavail, bsize } = await fs.statfs(folder);
  if (bavail * bsize < bytes + SPARE_BYTES) throw new UnsuitablePlace("space", bavail * bsize);
  return target;
}

/** Make the folder the data goes into, closed to the computer's other users. */
async function makePrivateFolder(folder, platform = process.platform) {
  if (platform !== "win32") return fs.mkdir(folder, { mode: 0o700 });
  // A folder on another drive starts out readable for every user of the computer.
  await powershell(
    `$rules = New-Object Security.AccessControl.DirectorySecurity
    $rules.SetAccessRuleProtection($true, $false)
    foreach ($who in [Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544') {
      $sid = New-Object Security.Principal.SecurityIdentifier $who
      $rules.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    }
    [void][IO.Directory]::CreateDirectory($env:FORMICAND_FOLDER, $rules)`,
    { FORMICAND_FOLDER: folder }
  );
}

module.exports = {
  UnsuitablePlace,
  contains,
  dataTarget,
  diskOf,
  isEmpty,
  leadsTo,
  lookAt,
  makePrivateFolder,
  sideOf,
  synchronized
};
