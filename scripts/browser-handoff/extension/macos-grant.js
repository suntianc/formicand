// The macOS cursor stays on one working tab until the user or a native window takes over.
export function createPageCursor() {
  let current,
    suppressed = false;
  function clear(s = current) {
    if (!s) return;
    if (s === current) current = undefined;
    s.page?.postMessage({ type: "clear-cursor" });
  }
  return {
    remove(s) {
      if (current === s) current = undefined;
    },
    suppressed: () => suppressed,
    suppress(value) {
      suppressed = value;
      if (value) clear();
    },
    show(s) {
      s.nativeInput = true;
      clear(s);
      s.page?.postMessage({ type: "native", on: true });
    },
    move(s, operation) {
      if (s.nativeInput && operation !== "observe") {
        s.nativeInput = false;
        s.page?.postMessage({ type: "native", on: false });
      }
      if (s.nativeInput || suppressed || s === current) return;
      clear();
      current = s;
    }
  };
}
