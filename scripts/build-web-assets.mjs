import { build, context } from "esbuild";
import { readFile, realpath, rm } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMath } from "./build-math.mjs";

const web = fileURLToPath(new URL("../web/", import.meta.url));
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
await rm(resolve(web, "assets/markdown/generated/shell"), { recursive: true, force: true });
const options = {
  absWorkingDir: web,
  entryPoints: ["app.js", "shell.css"],
  // Existing desktop source updaters publish this generated tree on upgrade and rollback.
  outdir: "assets/markdown/generated/shell",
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
          if (file.startsWith("..") || file.split(sep).includes("generated")) return;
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
