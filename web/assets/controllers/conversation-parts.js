import { reconcileParts, reconcileRange } from "../ui/reconcile.js";

/**
 * Bring the conversation's children to `parts`, touching only what changed since
 * `previous`. Expanding an earlier round or hydrating a virtual shell stays O(1)
 * in DOM work.
 * @returns whether anything changed, the nodes that did, and how many children each part has.
 */
export function patchConversationParts(scroll, previous, parts, frame) {
  const { partSignatures, exchangeKeys, exchangePartOffset } = frame;
  let changed = false;
  let bindRoots = [];
  let counts;
  // A confirmed send can push the oldest rounds off the loaded page. Align
  // the two pages before diffing so the visible replies keep their own DOM.
  if (previous && previous.exchangePartOffset === exchangePartOffset && exchangeKeys.length) {
    const dropped = previous.exchangeKeys.indexOf(exchangeKeys[0]);
    if (dropped > 0) {
      const sizes = [...previous.counts];
      const signatures = [...previous.partSignatures];
      const start = exchangePartOffset ? sizes[0] : 0;
      const removed = sizes.splice(exchangePartOffset, dropped).reduce((sum, count) => sum + count, 0);
      signatures.splice(exchangePartOffset, dropped);
      reconcileRange(scroll, "", start, removed);
      previous = { ...previous, counts: sizes, partSignatures: signatures };
      changed = true;
    }
  }
  if (previous && parts.length === previous.partSignatures.length) {
    counts = [...previous.counts];
    let offset = 0;
    for (let index = 0; index < parts.length; index += 1) {
      if (partSignatures[index] === previous.partSignatures[index]) {
        offset += counts[index];
        continue;
      }
      changed = true;
      const { count, nodes } = reconcileRange(scroll, parts[index], offset, counts[index]);
      counts[index] = count;
      offset += count;
      bindRoots.push(...nodes);
    }
  } else {
    let first = 0;
    if (previous)
      while (
        first < parts.length &&
        first < previous.partSignatures.length &&
        partSignatures[first] === previous.partSignatures[first]
      )
        first += 1;
    if (!previous || first < parts.length || parts.length !== previous.partSignatures.length) {
      changed = true;
      const kept = previous ? previous.counts.slice(0, first) : [];
      const offset = kept.reduce((sum, count) => sum + count, 0);
      const added = reconcileParts(scroll, parts.slice(kept.length), scroll.childNodes[offset] ?? null);
      counts = [...kept, ...added];
      if (!previous) bindRoots = [scroll];
      else {
        for (let index = offset; index < scroll.childNodes.length; index += 1)
          bindRoots.push(scroll.childNodes[index]);
      }
    }
  }
  return { changed, bindRoots, counts };
}

/** The first child in view, so a height change above it can be made up for. */
export function readingAnchor(scroll, scrollTop) {
  if (!(scroll.clientHeight > 0 && scrollTop > 0)) return undefined;
  for (const child of scroll.childNodes) {
    if (child.nodeType !== 1) continue;
    if ((child.offsetTop ?? 0) + (child.offsetHeight ?? 0) > scrollTop)
      return { node: child, top: child.offsetTop };
  }
  return undefined;
}
