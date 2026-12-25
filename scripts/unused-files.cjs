/**
 * Files of the npm packages that no installed copy reads, as globs from the
 * repository root. electron-builder.base.cjs and scripts/stage-app.mjs both
 * leave them out, so the desktop app, Queen and the server edition agree.
 * READMEs and license files stay: some packages state their license only there.
 */
const UNUSED_DEPENDENCY_FILES = [
  // Claude is supplied by the user. Exclude even stale or nested platform packages.
  "node_modules/**/@anthropic-ai/claude-agent-sdk-*/**",
  // Sources and declarations; the packages' entry points are compiled JavaScript.
  "node_modules/**/*.{ts,tsx,mts,cts}",
  "node_modules/**/test{,s}/**",
  "node_modules/**/example{,s}/**",
  "node_modules/**/{CHANGELOG,Changelog,changelog,HISTORY,History,history}.md",
  "node_modules/**/undici/docs/**",
  "node_modules/**/highlight.js/{styles,scss}/**",
  "node_modules/**/pi-coding-agent/docs/images/**",
  // PDFium's Node entry reads pdfium.wasm directly. Omit the duplicate inline build.
  "node_modules/@hyzyla/pdfium/dist/*.base64*.js",
  "node_modules/@imagemagick/magick-wasm/dist/x64/**",
  "node_modules/office-oxide-wasm/{node,bundler}/**",
  // The trace viewer, recorder and report pages of Playwright's command line.
  "node_modules/playwright-core/lib/vite/**",
  // Installed beside the x64 build; no 32-bit app is made.
  "node_modules/@yuuang/ffi-rs-win32-ia32-msvc/**"
];

module.exports = { UNUSED_DEPENDENCY_FILES };
