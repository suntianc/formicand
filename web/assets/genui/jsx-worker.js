import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { compileJsx } from "./jsx-compile.js";

// A dedicated Worker owns a single QuickJS runtime. The guest has no host
// functions. Input and output cross the VM boundary solely as JSON strings.
const engine = newQuickJSWASMModuleFromVariant(variant);
let vm;
let step;
let deadline;

// This function is serialized into QuickJS, never called in the Worker realm.
// Keep it self-contained. Hooks and callbacks exist only inside this closure.
function localView(render) {
  let state = [];
  let cursor;
  let handlers = [];
  function useState(initial) {
    const index = cursor++;
    if (index >= state.length) state.push(typeof initial === "function" ? initial() : initial);
    return [
      state[index],
      (next) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      }
    ];
  }
  function actionText(part) {
    if (Array.isArray(part)) return part.map(actionText).join("");
    if (part?.children) return actionText(part.children);
    // Counts rendered as n or String(n) can change on every click.
    return typeof part === "string" && !Number.isFinite(Number(part)) ? part : "";
  }
  function create(tag, props, site, ...children) {
    if (typeof tag === "function") return tag({ ...props, children });
    for (const key of ["onClick", "onChange", "onInput"]) {
      if (typeof props[key] !== "function") continue;
      const callback = props[key];
      if (props.disabled) {
        props[key] = null;
        continue;
      }
      const label = key === "onClick" ? (props["aria-label"] ?? props.label ?? actionText(children)) : null;
      const identity = JSON.stringify([site, key, props.key, props.type, label]);
      props[key] = handlers.push({ callback, identity }) - 1;
    }
    return { tag, props, children };
  }
  function draw() {
    cursor = 0;
    handlers = [];
    const tree = render(create, useState);
    if (tree == null) throw new Error("Missing return");
    return tree;
  }
  return (json) => {
    const input = JSON.parse(json);
    if (input.state) state = input.state;
    if (input.event) {
      if (!handlers.length) draw();
      const { id, target } = input.event;
      const handler = handlers[id]?.callback;
      if (typeof handler === "function") handler({ target, currentTarget: target });
    }
    const previous = handlers;
    const tree = draw();
    // Indexes can be reused by a different JSX element or callback. Only
    // send the invalidated indexes to the host. Code stays inside QuickJS.
    const retired = [];
    previous.forEach(({ identity, callback }, id) => {
      const next = handlers[id];
      if (
        next?.identity !== identity ||
        Function.prototype.toString.call(callback) !== Function.prototype.toString.call(next.callback)
      )
        retired.push(id);
    });
    return JSON.stringify({ tree, state, retired, interactive: handlers.length > 0 });
  };
}

function checked(result) {
  if (result.error) {
    // Don't inspect a guest exception: even its toString may execute code.
    result.error.dispose();
    throw new Error("本地演算出错或超出资源限制");
  }
  return result.value;
}

async function start(source) {
  const body = compileJsx(source);
  const quick = await engine;
  const runtime = quick.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(() => performance.now() > deadline);
  vm = runtime.newContext();
  deadline = performance.now() + 100;
  const program = `(${localView.toString()})(function(__queenNode, useState) { "use strict";\n${body}\n})`;
  step = checked(vm.evalCode(program, "queen-view.js", { type: "global" }));
}

function update(input) {
  deadline = performance.now() + 80;
  const argument = vm.newString(JSON.stringify(input));
  try {
    const result = checked(vm.callFunction(step, vm.undefined, argument));
    try {
      if (vm.typeof(result) !== "string") throw new Error("显示内容无效");
      const json = vm.getString(result);
      if (json.length > 131072) throw new Error("显示内容过多");
      return json;
    } finally {
      result.dispose();
    }
  } finally {
    argument.dispose();
  }
}

globalThis.onmessage = async ({ data }) => {
  try {
    if (!vm) await start(data.source);
    globalThis.postMessage({ json: update({ state: data.state, event: data.event }) });
  } catch (error) {
    globalThis.postMessage({ error: String(error.message).slice(0, 250) });
  }
};
