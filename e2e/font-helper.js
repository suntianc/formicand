/** Inspect glyphs Chromium actually drew. A computed family can hide a failed font request. */
export async function renderedFonts(page, selector) {
  await page.locator(selector).first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts.filter((face) => face.isCustomFont).map((face) => face.postScriptName);
  } finally {
    await session.detach();
  }
}
