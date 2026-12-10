const { randomBytes, timingSafeEqual } = require("node:crypto");

const marker = "x-formicand-desktop-nonce";

/** A window-lifetime capability lets the protocol handler add the host-only session. */
function createSessionTransport({ getSelected, requestToken }) {
  let current;
  const presentedBy = (headers) => {
    const presented = headers.get(marker);
    return (
      typeof presented === "string" &&
      typeof current === "string" &&
      /^[a-f0-9]{64}$/.test(presented) &&
      timingSafeEqual(Buffer.from(presented), Buffer.from(current))
    );
  };
  return {
    rotate() {
      current = randomBytes(32).toString("hex");
      return current;
    },
    nonce: () => current,
    /** Whether a request carries this window's capability, as only the trusted main window can. */
    verify: (request) => presentedBy(request.headers),
    authorize(request) {
      const headers = new Headers(request.headers);
      const matches = presentedBy(headers);
      headers.delete(marker);
      headers.delete("x-formicand-token");
      const selected = getSelected();
      const url = new URL(request.url);
      if (matches && selected && url.origin === selected.url && url.pathname.startsWith("/api/")) {
        const token = requestToken(selected);
        if (token) headers.set("x-formicand-token", token);
      }
      // Redirects return to the protocol handler so credentials are reevaluated
      // against the target origin instead of following a cross-origin Location.
      return new Request(request, { headers, redirect: "manual" });
    }
  };
}
module.exports = { createSessionTransport };
