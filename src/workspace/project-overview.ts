import { readFile, realpath } from "node:fs/promises";
import { containedFile, UnsafePath } from "./contained-path.js";
import type { ProjectFileIndex } from "./project-file-index.js";

const markers = new Map([
  ["package.json", "Node.js"],
  ["tsconfig.json", "TypeScript"],
  ["pyproject.toml", "Python"],
  ["requirements.txt", "Python"],
  ["Cargo.toml", "Rust"],
  ["go.mod", "Go"],
  ["project.godot", "Godot"],
  ["pom.xml", "Java"],
  ["build.gradle", "Gradle"],
  ["build.gradle.kts", "Gradle"],
  ["Package.swift", "Swift"],
  ["CMakeLists.txt", "CMake"],
  ["Gemfile", "Ruby"],
  ["composer.json", "PHP"],
  ["pubspec.yaml", "Dart"]
]);
const packages = new Map([
  ["typescript", "TypeScript"],
  ["electron", "Electron"],
  ["react", "React"],
  ["vue", "Vue"],
  ["next", "Next.js"],
  ["nuxt", "Nuxt"],
  ["svelte", "Svelte"],
  ["@angular/core", "Angular"],
  ["express", "Express"],
  ["@earendil-works/pi-ai", "Pi"],
  ["vite", "Vite"]
]);
const skip = /^(?:\.|node_modules$|dist$|build$|target$|vendor$|coverage$|__pycache__$|out$|venv$)/i;
const directory = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,39}$/u;
const commonFolders = [
  "src",
  "apps",
  "packages",
  "web",
  "desktop",
  "app",
  "lib",
  "server",
  "client",
  "test",
  "tests",
  "docs"
];

function unavailable(error: unknown) {
  return (
    error instanceof UnsafePath ||
    (error instanceof Error &&
      "code" in error &&
      ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(error.code)))
  );
}

// Only fixed names leave the host. Never serialize scripts, package values, URLs or source.
async function manifestStack(root: string, path: string, name: string, label: string) {
  try {
    const file = await containedFile(root, path);
    const labels = [label];
    if (file.stat.size > 128 * 1024) return labels;
    if (name === "package.json") {
      const manifest: unknown = JSON.parse(await readFile(file.absolutePath, "utf8"));
      if (!manifest || typeof manifest !== "object") return labels;
      const groups = ["dependencies", "devDependencies"].map(
        (key) => (manifest as Record<string, unknown>)[key]
      );
      for (const [key, tag] of packages)
        if (groups.some((group) => group && typeof group === "object" && Object.hasOwn(group, key)))
          labels.push(tag);
    } else if (label === "Python") {
      const requirements = (await readFile(file.absolutePath, "utf8")).replace(/#.*/g, "");
      for (const framework of ["Django", "FastAPI", "Flask"])
        if (
          new RegExp('(?:^|[\\s"\\x27])' + framework + '(?=[\\s"\\x27=<>~!\\[;]|$)', "im").test(requirements)
        )
          labels.push(framework);
    }
    return labels;
  } catch (error) {
    if (error instanceof SyntaxError) return [label];
    if (unavailable(error)) return [];
    throw error;
  }
}

// Use the same lifetime as the composer's immutable @ file listing.
const overviews = new WeakMap<readonly string[], ReturnType<typeof inspect>>();
function inspect(root: string, files: readonly string[]) {
  const indexed = new Set(files);
  const folders = new Set<string>();
  const subfolders = new Set<string>();
  for (const path of files) {
    const [top, child, leaf] = path.split("/", 3);
    if (!child || skip.test(top) || !directory.test(top)) continue;
    folders.add(top);
    if (leaf && ["src", "apps", "packages"].includes(top) && !skip.test(child) && directory.test(child))
      subfolders.add(top + "/" + child);
  }
  const top = commonFolders.filter((name) => folders.delete(name));
  const structure: string[] = [];
  let available = 180;
  for (const name of [...top, ...[...folders].sort()].slice(0, 8).concat([...subfolders].sort())) {
    if (available < name.length) continue;
    structure.push(name);
    available -= name.length;
    if (structure.length === 10) break;
  }
  const stacks = new Map<string, Promise<string[]>>();
  function stack(prefix: string) {
    const cached = stacks.get(prefix);
    if (cached) return cached;
    const jobs = [];
    for (const [name, label] of markers) {
      const path = prefix + name;
      if (indexed.has(path)) jobs.push(manifestStack(root, path, name, label));
    }
    const result = Promise.all(jobs).then((groups) => groups.flat());
    stacks.set(prefix, result);
    return result;
  }
  return async (references: string[]) => {
    const prefixes = new Set([""]);
    for (const path of references) {
      if (!indexed.has(path)) continue;
      for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
        const prefix = path.slice(0, slash + 1);
        if ([...markers.keys()].some((name) => indexed.has(prefix + name))) {
          prefixes.add(prefix);
          break;
        }
      }
      if (prefixes.size >= 4) break;
    }
    const labels = (await Promise.all([...prefixes].map(stack))).flat();
    return { stack: [...new Set(labels)].slice(0, 12), structure };
  };
}

export async function projectOverview(index: ProjectFileIndex, root: string, references: string[]) {
  try {
    const files = await index.files(root);
    let overview = overviews.get(files);
    if (!overview) {
      overview = inspect(await realpath(root), files);
      overviews.set(files, overview);
    }
    return await overview(references);
  } catch (error) {
    if (unavailable(error)) return undefined;
    throw error;
  }
}
