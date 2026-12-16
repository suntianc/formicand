export const siteIcon =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7"/></svg>'
  );

/** Keep synthetic visits offline, including the separate preview requests made by the renderer. */
export async function mockSourcePreviews(page, iconFor = () => siteIcon) {
  const requests = [];
  await page.route("**/api/link-preview**", async (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    requests.push(url);
    await route.fulfill({ json: { url, title: "Site home", icon: await iconFor(url) } });
  });
  return requests;
}
