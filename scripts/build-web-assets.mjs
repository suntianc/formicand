import { build, context } from "esbuild";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMath } from "./build-math.mjs";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const pickerStyles = resolve(web, "../scripts/browser-handoff/extension/model-picker.css");
// The shell uses px for both text and geometry. Scale just its type tokens and
// explicit text metrics. Relative sizes already follow their parent, and the
// generated math styles own their own proportions.
function scaleTextMetrics(css) {
  return css.replace(
    /^(\s*(?:font(?:-size)?|line-height|--ui-font-size|--(?:(?:ui|panel)-)?type-[\w-]+):\s*)([^;{}]+);/gm,
    (declaration, property, value) => {
      if (value.includes("calc(")) return declaration;
      return (
        property +
        value.replace(
          /clamp\([^()]+\)|\b\d+(?:\.\d+)?px\b/g,
          (size) => `calc(${size} * var(--text-scale, 1))`
        ) +
        ";"
      );
    }
  );
}

await buildMath();
// Hashed chunk names change with their contents; drop the previous build's.
const outdir = "assets/markdown/generated/shell";
const destination = resolve(web, outdir);
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
// esbuild embeds the parser and VM in the offline Worker. Keep their notices
// alongside it even when the desktop package omits development dependencies.
const libraries = [
  "acorn",
  "acorn-jsx",
  "quickjs-emscripten-core",
  "@jitl/quickjs-singlefile-browser-release-sync"
];
const notices = await Promise.all(
  libraries.map(
    async (name) => name + "\n\n" + (await readFile(resolve(web, "../node_modules", name, "LICENSE"), "utf8"))
  )
);
await writeFile(resolve(destination, "queen-jsx-LICENSE.txt"), notices.join("\n\n"));
const options = {
  absWorkingDir: web,
  entryPoints: ["app.js", "shell.css", { in: "assets/genui/jsx-worker.js", out: "queen-jsx-worker" }],
  // Existing desktop source updaters publish this generated tree on upgrade and rollback.
  outdir,
  bundle: true,
  splitting: true,
  format: "esm",
  target: "esnext",
  charset: "utf8",
  minify: true,
  // Shared chunks are all called "chunk"; the hash tells them apart.
  chunkNames: "[name]-[hash]",
  logLevel: "info",
  plugins: [
    {
      name: "shipped-assets",
      setup(builder) {
        builder.onLoad({ filter: /\.css$/ }, async ({ path }) => {
          const file = relative(web, path);
          if ((file.startsWith("..") && path !== pickerStyles) || file.split(sep).includes("generated"))
            return;
          return { contents: scaleTextMetrics(await readFile(path, "utf8")), loader: "css" };
        });
        // Keep fonts and the working indicator at their shipped URLs.
        builder.onResolve({ filter: /\.(woff2?|ttf|png|webp)$/ }, async ({ path, resolveDir }) => {
          const asset = await realpath(resolve(resolveDir, path));
          return { path: "/" + relative(web, asset).split(sep).join("/"), external: true };
        });
      }
    }
  ]
};

if (process.argv.includes("--watch")) {
  const compiler = await context({ ...options, sourcemap: "linked" });
  await compiler.watch();
} else {
  await build(options);
}
