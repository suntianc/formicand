import { execFileSync } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const numeric = "(?:0|[1-9]\\d*)";
const prerelease = `(?:${numeric}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const semver = new RegExp(
  `^${numeric}\\.${numeric}\\.${numeric}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`
);

/** The GitHub owner/repo a release belongs to, from a package.json repository or a plain value. */
export function releaseRepository(value) {
  const raw = typeof value === "object" && value ? value.url : value;
  const repository = String(raw ?? "")
    .replace(/^git\+/, "")
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/^git@github\.com:/, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repository))
    throw new Error("未配置有效的 GitHub 仓库；package.json 的 repository 应为 owner/repo");
  return repository;
}

export function releaseAssetUrl(repository, tag, name) {
  return `https://github.com/${releaseRepository(repository)}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

/** Before 1.0 every version is a preview, with or without a suffix; stable releases start at 1.0.0. */
function isPrerelease(version) {
  return version.startsWith("0.") || version.split("+")[0].includes("-");
}

export function releaseMetadata(version, lockVersion, tag) {
  if (typeof version !== "string" || /[\r\n]/.test(version) || !semver.test(version))
    throw new Error("Package version must be a release version with no path or shell characters");
  if (lockVersion !== version)
    throw new Error("package.json and package-lock.json versions differ; update them together");
  if (tag !== `v${version}`) throw new Error(`Release tag must be v${version}, matching package.json`);
  const dmg = `release/Formicand-${version}-mac-arm64.dmg`;
  return {
    tag,
    version,
    prerelease: isPrerelease(version),
    dmg,
    checksum: `${dmg}.sha256`
  };
}

/**
 * The release `tag` will name, built from the checked-out commit. A draft has no tag yet: publishing
 * it creates the tag. One that does exist here must already point at this commit.
 */
export async function validateRelease(root, tag, expectedCommit) {
  const source = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(resolve(root, "package-lock.json"), "utf8"));
  const metadata = releaseMetadata(source.version, lock.version, tag);
  if (lock.packages?.[""]?.version !== source.version)
    throw new Error("package-lock.json root package version differs; update it with package.json");
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = git(["rev-parse", "HEAD"]);
  if (expectedCommit && expectedCommit !== commit)
    throw new Error("Checked-out commit differs from the requested one; name it by its full SHA");
  if (
    git(["tag", "--list", metadata.tag]) &&
    git(["rev-parse", "--verify", `refs/tags/${metadata.tag}^{commit}`]) !== commit
  )
    throw new Error("Checked-out commit differs from the release tag; refusing to package another revision");
  if (git(["status", "--porcelain", "--untracked-files=normal"]))
    throw new Error("Release source has uncommitted changes; commit and validate it before packaging");
  return { ...metadata, commit };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const metadata = await validateRelease(process.cwd(), process.env.RELEASE_TAG, process.env.RELEASE_COMMIT);
  if (process.env.GITHUB_OUTPUT)
    await appendFile(
      process.env.GITHUB_OUTPUT,
      Object.entries(metadata)
        .map(([key, value]) => `${key}=${value}\n`)
        .join("")
    );
  console.log(`Release ${metadata.tag} from ${metadata.commit}: ${metadata.dmg}`);
}
