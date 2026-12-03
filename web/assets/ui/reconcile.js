// Patch only changed nodes. Stable disclosure, text and animation nodes keep
// their focus, reading position and animation phase during streaming updates.
const key = (node) =>
  node.nodeType === 1
    ? node.getAttribute("data-view-key") ||
      node.getAttribute("data-activity-key") ||
      node.getAttribute("data-history-key") ||
      node.getAttribute("data-recovery-task") ||
      ""
    : "";
const matches = (left, right) =>
  left && left.nodeType === right.nodeType && left.nodeName === right.nodeName && key(left) === key(right);

// Build the lookup lazily; an append-only update normally needs no index.
function findKeyed(nodes) {
  const byKey = new Map();
  for (const node of nodes) {
    const id = key(node);
    if (id) byKey.set(node.nodeName + ":" + id, node);
  }
  return (node) => byKey.get(node.nodeName + ":" + key(node));
}
function patchChildren(parent, source, start = parent.firstChild) {
  let current = start;
  let lookup;
  for (const next of [...source.childNodes]) {
    if (!matches(current, next)) {
      const found = key(next) && (lookup ??= findKeyed(parent.childNodes))(next);
      if (found && parent.moveBefore) parent.moveBefore(found, current);
      else if (found) parent.insertBefore(found, current);
      // The source is a throwaway fragment: its nodes move in, uncopied.
      else parent.insertBefore(next, current);
      current = found || (current ? current.previousSibling : parent.lastChild);
    }
    patchNode(current, next);
    current = current.nextSibling;
  }
  while (current) {
    const next = current.nextSibling;
    current.remove();
    current = next;
  }
}

function patchNode(node, source) {
  if (node === source) return;
  if (node.nodeType !== 1) {
    const previous = node.nodeValue;
    const next = source.nodeValue;
    if (previous !== next) {
      if (node.appendData && next.startsWith(previous)) node.appendData(next.slice(previous.length));
      else node.nodeValue = next;
    }
    return;
  }
  // A rich block whose source is unchanged keeps what the reader did with it
  // (wrap, view, expanded rows) and what the page drew into it (a diagram).
  const owned = node.getAttribute("data-ui-owned");
  if (owned && owned === source.getAttribute("data-ui-owned")) return;
  const keepOpen = node.nodeName === "DETAILS" && node.hasAttribute("data-activity-key");
  const uploadSrc = node.nodeName === "IMG" ? node.getAttribute("data-upload-src") : null;
  const keepUploadImage = Boolean(uploadSrc) && uploadSrc === source.getAttribute("data-upload-src");
  for (const attribute of [...node.attributes]) {
    if (attribute.name === "data-native-motion" || attribute.name === "data-in-viewport") continue;
    if (keepOpen && attribute.name === "open") continue;
    if (keepUploadImage && (attribute.name === "src" || attribute.name === "data-upload-loaded")) continue;
    if (!source.hasAttribute(attribute.name)) node.removeAttribute(attribute.name);
  }
  for (const attribute of [...source.attributes]) {
    if (node.getAttribute(attribute.name) !== attribute.value)
      node.setAttribute(attribute.name, attribute.value);
  }
  patchChildren(node, source);
}

export function reconcileMarkup(parent, markup) {
  const template = parent.ownerDocument.createElement("template");
  template.innerHTML = markup;
  patchChildren(parent, template.content);
}

/**
 * Patch the children from `start` on to the markup in `parts`, leaving every
 * child before `start` untouched. Returns how many top-level nodes each part
 * became, so a caller can find where a later part begins next time.
 */
export function reconcileParts(parent, parts, start = parent.firstChild) {
  const fragment = parent.ownerDocument.createDocumentFragment();
  const counts = parts.map((part) => {
    const template = parent.ownerDocument.createElement("template");
    template.innerHTML = part;
    const count = template.content.childNodes.length;
    fragment.append(template.content);
    return count;
  });
  patchChildren(parent, fragment, start);
  return counts;
}

/**
 * Patch only `oldCount` consecutive children starting at `startIndex` with the
 * top-level nodes parsed from `markup`, leaving every sibling outside that
 * slice untouched. Returns `{ count, nodes }`.
 */
export function reconcileRange(parent, markup, startIndex, oldCount) {
  const template = parent.ownerDocument.createElement("template");
  template.innerHTML = markup;
  const nextNodes = [...template.content.childNodes];
  const anchor = parent.childNodes[startIndex + oldCount] ?? null;
  const existing = [];
  for (let index = 0; index < oldCount; index += 1) {
    const node = parent.childNodes[startIndex + index];
    if (node) existing.push(node);
  }
  const used = new Set();
  const nodes = [];
  let cursor = 0;
  let lookup;
  for (const next of nextNodes) {
    while (cursor < existing.length && used.has(existing[cursor])) cursor += 1;
    let current = existing[cursor];
    if (!matches(current, next)) {
      const nextKey = key(next);
      const found = nextKey && (lookup ??= findKeyed(existing))(next);
      if (found && !used.has(found)) {
        parent.insertBefore(found, current ?? anchor);
        current = found;
      } else {
        parent.insertBefore(next, current ?? anchor);
        current = next;
      }
    }
    used.add(current);
    patchNode(current, next);
    nodes.push(current);
  }
  for (const node of existing) if (!used.has(node)) node.remove();
  return { count: nodes.length, nodes };
}
