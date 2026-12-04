// Test host for Chromium renderer coverage. Native integration tests use the Electron preload.
(() => {
  let session;
  const send = window.fetch.bind(window);
  const nonce = crypto.randomUUID();
  window.fetch = (url, options = {}) => {
    const headers = new Headers(options.headers);
    const target = new URL(url, location.href);
    if (
      headers.get("x-formicand-desktop-nonce") === nonce &&
      target.origin === location.origin &&
      target.pathname.startsWith("/api/")
    ) {
      headers.delete("x-formicand-desktop-nonce");
      if (session) headers.set("x-formicand-token", session);
      return send(url, { ...options, headers, redirect: "manual" });
    }
    return send(url, options);
  };
  // Upload progress uses XHR; it carries the same renderer nonce as fetch.
  window.XMLHttpRequest = class extends XMLHttpRequest {
    open(method, url, ...options) {
      const target = new URL(url, location.href);
      this.fixtureUpload =
        method.toUpperCase() === "POST" &&
        target.origin === location.origin &&
        target.pathname === "/api/uploads";
      return super.open(method, url, ...options);
    }
    setRequestHeader(name, value) {
      if (this.fixtureUpload && name.toLowerCase() === "x-formicand-desktop-nonce" && value === nonce) {
        if (session) super.setRequestHeader("x-formicand-token", session);
        return;
      }
      super.setRequestHeader(name, value);
    }
  };
  const host = window.formicandDesktop;
  window.formicandDesktop = {
    appearance: {
      initial: { preference: localStorage.getItem("formicand.appearance") ?? "dark" },
      onChange() {},
      async set(preference) {
        localStorage.setItem("formicand.appearance", preference);
        return { preference };
      }
    },
    computerUse: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      requestablePermissions: ["screenRecording", "accessibility"]
    }),
    // The desktop host opens the original in its own window; a page window stands in for it.
    artifactViewer: {
      async open(url) {
        window.open(url, "_blank");
      },
      onClosed() {}
    },
    onPrepareClose() {},
    ...host,
    transportNonce: nonce,
    backend: {
      ...host?.backend,
      async authorize(input) {
        const result = await window.authorizeTestRenderer(input);
        session = result.session.token;
        delete result.session.token;
        return result;
      }
    }
  };
})();
