/** Inspect glyphs Chromium actually drew. A computed family can hide a failed font request. */
export async function renderedFonts(page, selector, frameSelector) {
  const scope = frameSelector ? page.frameLocator(frameSelector) : page;
  const element = scope.locator(selector).first();
  await element.waitFor();
  await element.evaluate(async (node) => {
    await node.ownerDocument.fonts.ready;
  });
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    let documentId = root.nodeId;
    if (frameSelector) {
      const frame = await session.send("DOM.querySelector", { nodeId: documentId, selector: frameSelector });
      const { node } = await session.send("DOM.describeNode", { nodeId: frame.nodeId, pierce: true });
      documentId = node.contentDocument.nodeId;
    }
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: documentId, selector });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts.filter((face) => face.isCustomFont).map((face) => face.postScriptName);
  } finally {
    await session.detach();
  }
}
