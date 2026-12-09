import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

/**
 * Stands in for `computer-use-linux mcp`: answers its tools with the shapes
 * v0.7.67 returns, and appends each tools/call to LINUX_FIXTURE_LOG as one
 * JSON line. LINUX_FIXTURE_REFUSE names a tool that answers ok: false;
 * LINUX_FIXTURE_UNFOCUSED=1 keeps the editor without the focus.
 */
const log = process.env.LINUX_FIXTURE_LOG;
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const editor = {
  window_id: 4_294_967_301,
  title: "Notes — Text Editor",
  app_id: "org.gnome.TextEditor",
  pid: 4242,
  bounds: { x: 100, y: 50, width: 800, height: 600 },
  // LINUX_FIXTURE_UNFOCUSED: the owner switched away, and raising the window did not take the focus back.
  focused: process.env.LINUX_FIXTURE_UNFOCUSED !== "1",
  hidden: false,
  client_type: "wayland",
  backend: "gnome-shell-extension"
};
const windows = [
  editor,
  {
    ...editor,
    window_id: 7,
    title: "~",
    app_id: "org.gnome.Ptyxis",
    pid: 4300,
    terminal: { tty: "/dev/pts/3" }
  },
  {
    ...editor,
    window_id: 8,
    title: "shell",
    app_id: "com.example.shell",
    pid: 4301,
    terminal: { tty: "/dev/pts/4" }
  },
  { ...editor, window_id: 9, title: "Passwords", app_id: "org.keepassxc.KeePassXC", pid: 4302 },
  // A backend that reports no pid cannot be targeted.
  { ...editor, window_id: 10, title: "No pid", app_id: "org.example.Nopid", pid: null }
];
const tree = [
  {
    index: 0,
    depth: 0,
    object_ref: ":1.40/org/a11y/atspi/accessible/1",
    role: "frame",
    name: "Notes",
    states: ["enabled", "active"]
  },
  {
    index: 3,
    parent_index: 0,
    depth: 1,
    object_ref: ":1.40/org/a11y/atspi/accessible/7",
    role: "push button",
    name: "Save",
    states: ["enabled", "sensitive", "focusable"],
    actions: ["click"]
  },
  {
    index: 4,
    parent_index: 0,
    depth: 1,
    object_ref: ":1.40/org/a11y/atspi/accessible/9",
    role: "text",
    name: "Body",
    states: ["enabled", "editable"],
    text: { character_count: 5, content: "hello" },
    supports_editable_text: true
  },
  {
    index: 5,
    parent_index: 0,
    depth: 1,
    object_ref: ":1.40/org/a11y/atspi/accessible/10",
    role: "filler",
    states: []
  }
];
const structured = (value, content = []) => ({
  structuredContent: value,
  isError: value.ok === false,
  content: [...content, { type: "text", text: JSON.stringify(value) }]
});
function answer(name, args) {
  if (log) appendFileSync(log, JSON.stringify({ name, args }) + "\n");
  if (name === process.env.LINUX_FIXTURE_REFUSE)
    return structured({ ok: false, implemented: true, action: name, message: "the portal refused input" });
  if (name === "list_windows") return structured({ backend: "gnome-shell-extension", windows, note: "" });
  if (name === "get_app_state")
    return structured(
      {
        window_context: windows.find((window) => window.window_id === args.window_id) ?? null,
        backend: "gnome-shell-extension",
        screenshot: {
          mime_type: "image/png",
          source: "gnome-shell",
          width: 400,
          height: 300,
          coordinate_width: 800,
          coordinate_height: 600,
          scale: 0.5,
          resized: true,
          bytes: 70,
          original_bytes: 70,
          max_bytes: 2097152,
          format: "png",
          cropped_to_window: true
        },
        snapshot_id: "snap-1",
        accessibility_tree: tree,
        accessibility_tree_raw_count: tree.length,
        accessibility_tree_partial: false,
        tree_scoped: true,
        accessibility_tree_truncated: false,
        readiness: {},
        message: ""
      },
      [{ type: "image", data: image, mimeType: "image/png" }]
    );
  return structured({ ok: true, implemented: true, action: name, message: "done" });
}
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize")
    reply(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "computer-use-linux", version: "0.7.67" }
    });
  else if (message.method === "tools/call")
    reply(message.id, answer(message.params.name, message.params.arguments));
});
