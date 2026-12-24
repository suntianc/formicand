import { icon } from "./icons.js";

// Each type has two drawings in file-icons.svg. Keep the file filters and the gallery
// on the same list of extensions and special filenames as the rendered icons.
export const fileTypes = [
  // 文档与办公
  ["word", "text", "Word", "doc docx odt pages"],
  ["excel", "table", "Excel", "xls xlsx xlsm ods numbers"],
  ["powerpoint", "text", "PowerPoint", "ppt pptx odp key"],
  ["pdf", "text", "PDF", "pdf"],
  ["markdown", "text", "Markdown", "md mdx markdown", "readme"],
  ["text", "text", "纯文本", "txt text rst"],
  ["rich-text", "text", "富文本", "rtf rtfd"],
  ["tex", "text", "LaTeX", "tex latex bib sty"],
  // 数据与配置
  ["csv", "table", "CSV", "csv"],
  ["tsv", "table", "TSV", "tsv"],
  ["json", "json", "JSON", "json json5 jsonc geojson"],
  ["json-lines", "code", "JSON Lines", "jsonl ndjson"],
  ["xml", "code", "XML", "xml xsd xsl rss atom plist"],
  ["yaml", "language", "YAML", "yaml yml"],
  ["toml", "code", "TOML", "toml"],
  ["ini", "code", "配置", "ini conf config cfg properties editorconfig"],
  ["sql", "code", "SQL", "sql ddl dml"],
  ["database", "code", "数据库", "db sqlite sqlite3 db3 mdb"],
  ["graphql", "code", "GraphQL", "gql graphql graphqls"],
  ["protobuf", "code", "Protobuf", "proto"],
  // 编程语言
  ["typescript", "language", "TypeScript", "ts mts cts"],
  ["javascript", "language", "JavaScript", "js mjs cjs"],
  ["python", "language", "Python", "py pyi pyw"],
  ["go", "language", "Go", "go"],
  ["rust", "language", "Rust", "rs"],
  ["java", "language", "Java", "java jar class"],
  ["kotlin", "language", "Kotlin", "kt kts"],
  ["swift", "language", "Swift", "swift"],
  ["c", "language", "C", "c"],
  ["cpp", "language", "C++", "cc cpp cxx hpp hh hxx"],
  ["csharp", "code", "C#", "cs csx"],
  ["header", "language", "头文件", "h"],
  ["ruby", "language", "Ruby", "rb rake", "rakefile gemfile"],
  ["php", "language", "PHP", "php phtml php8"],
  ["dart", "language", "Dart", "dart"],
  ["lua", "language", "Lua", "lua"],
  ["zig", "code", "Zig", "zig"],
  ["r", "code", "R", "r rmd"],
  // 网页与组件
  ["html", "language", "HTML", "html htm xhtml"],
  ["css", "language", "CSS", "css scss sass less styl"],
  ["vue", "language", "Vue", "vue"],
  ["svelte", "language", "Svelte", "svelte"],
  ["tsx", "language", "TSX", "tsx"],
  ["jsx", "language", "JSX", "jsx"],
  // 工程文件
  ["shell", "shell", "终端脚本", "sh bash zsh ksh fish ps1 bat cmd bats", "makefile justfile procfile"],
  ["env", "code", "环境变量", "env", ".env .env.*"],
  ["git", "code", "Git", "", ".gitignore .gitattributes .gitmodules .gitconfig .gitkeep"],
  [
    "container",
    "code",
    "容器配置",
    "dockerfile",
    "dockerfile dockerfile.* docker-compose* compose.yaml compose.yml .dockerignore containerfile"
  ],
  ["lock", "code", "依赖锁", "lock", "yarn.lock pnpm-lock.yaml package-lock.json bun.lockb bun.lock"],
  ["diff", "code", "差异补丁", "diff patch"],
  ["log", "text", "日志", "log out trace"],
  ["notebook", "code", "Jupyter", "ipynb"],
  ["diagram", "code", "Mermaid", "mmd mermaid"],
  ["nix", "code", "Nix", "nix"],
  [
    "code",
    "code",
    "其他源码",
    "scala m mm pl ex exs erl hs clj nim d groovy asm pas f90 cljc gradle elm wasm prisma"
  ],
  ["binary", "file", "二进制", "bin exe dylib dll so o obj dat"],
  // 媒体与通用
  ["image", "image", "图片", "png jpg jpeg gif bmp ico webp tif tiff heic heif avif raw psd"],
  ["svg", "image", "矢量图", "svg svgz eps ai pen fig"],
  ["audio", "file", "音频", "mp3 m4a ogg opus wav flac aac aiff wma"],
  ["video", "file", "视频", "mp4 m4v mov webm avi mkv mpg mpeg wmv"],
  ["archive", "archive", "压缩包", "zip tar gz tgz rar 7z bz2 xz zst dmg", "tar.gz tar.xz"],
  ["font", "file", "字体", "otf ttf ttc woff woff2 eot"],
  ["folder", "directory", "文件夹", ""],
  ["file", "file", "其他文件", ""]
].map(([id, kind, label, extensions, names = ""]) => ({ id, kind, label, extensions, names }));

const byId = new Map(fileTypes.map((type) => [type.id, type]));
const byExtension = new Map();
const byName = new Map();
const prefixes = [];
for (const type of fileTypes) {
  if (type.extensions) {
    for (const ext of type.extensions.split(" ")) byExtension.set(ext, type);
  }
  if (type.names) {
    for (const name of type.names.split(" ")) {
      if (name.endsWith("*")) prefixes.push([name.slice(0, -1), type]);
      else byName.set(name, type);
    }
  }
}

function fileType(path, directory = false) {
  if (directory || /[\\/]$/.test(path)) return byId.get("folder");
  const name = String(path ?? "")
    .split(/[\\/]/)
    .pop()
    .toLowerCase();
  // package-lock.json, .env.local and similar names take priority over suffixes.
  if (byName.has(name)) return byName.get(name);
  for (const [prefix, type] of prefixes) if (name.startsWith(prefix)) return type;
  const dot = name.lastIndexOf(".");
  return (dot >= 0 && byExtension.get(name.slice(dot + 1))) || byId.get("file");
}

export function fileKind(name) {
  return fileType(name).kind;
}

// The desktop host revalidates external <use> URLs on each render. Load the local
// sheet once, on the first file, and keep subsequent references in the document.
let requested = false;
async function loadFileIcons(target) {
  const response = await fetch("/assets/file-icons.svg");
  if (!response.ok) throw new Error("file-icons.svg: HTTP " + response.status);
  const svg = new DOMParser().parseFromString(await response.text(), "image/svg+xml");
  if (svg.querySelector("parsererror") || svg.documentElement.localName !== "svg")
    throw new Error("Invalid file-icons.svg");
  target.append(...svg.documentElement.children);
}

/** The compact drawing is for icons below 20px. */
export function fileIcon(name, { large = false, directory = false, className = "file-icon" } = {}) {
  if (!requested && typeof document !== "undefined") {
    const target = document.querySelector("svg.icon-defs");
    if (target) {
      requested = true;
      loadFileIcons(target).catch((error) => {
        requested = false;
        console.error(error);
      });
    }
  }
  const { id, kind } = fileType(name, directory);
  return icon("type-" + id + (large ? "" : "-small"), className + " is-" + kind);
}
