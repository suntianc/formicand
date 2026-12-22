// Installed only inside QuickJS. This module never executes guest code in Node.
export function installCuaGuest() {
  const rpc = globalThis.__cuaRpc;
  const print = globalThis.__cuaPrint;
  const stringify = JSON.stringify.bind(JSON);
  const parse = JSON.parse.bind(JSON);
  const GuestWeakMap = WeakMap,
    GuestError = Error;
  const lookupErrors = new GuestWeakMap();
  const rememberLookup = lookupErrors.set.bind(lookupErrors),
    lookupOf = lookupErrors.get.bind(lookupErrors);
  const getDescriptor = Object.getOwnPropertyDescriptor,
    ownKeys = Reflect.ownKeys,
    hasOwn = Object.hasOwn;
  function boundedStringify(value) {
    const depths = new GuestWeakMap();
    return stringify(value, function (_key, entry) {
      if (entry && typeof entry === "object") {
        const depth = (depths.get(this) ?? -1) + 1;
        if (depth > 24) {
          const error = new GuestError("CUA JSON nesting exceeds the limit");
          error.errorCode = "output_limit";
          throw error;
        }
        depths.set(entry, depth);
      }
      return entry;
    });
  }
  function failureResult(thrown) {
    let fields = "",
      hasMessage = false;
    if (thrown && (typeof thrown === "object" || typeof thrown === "function")) {
      const keys = [
        "message",
        "name",
        "stack",
        "errorCode",
        "timeoutReason",
        "dispatchStatus",
        "requiresObservation",
        "status",
        "nextStep"
      ];
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        try {
          const descriptor = getDescriptor(thrown, key);
          if (!descriptor || !hasOwn(descriptor, "value")) continue;
          const value = descriptor.value,
            type = typeof value;
          if (type !== "string" && type !== "number" && type !== "boolean") continue;
          // Quote primitives only: no guest toJSON, recursive graph or getter is invoked.
          fields +=
            (fields ? "," : "") +
            stringify(key) +
            ":" +
            stringify(type === "string" ? value.slice(0, 2048) : value);
          if (key === "message") hasMessage = true;
        } catch {}
      }
    }
    if (!hasMessage)
      fields +=
        (fields ? "," : "") +
        '"message":' +
        stringify(typeof thrown === "string" ? thrown.slice(0, 2048) : "CUA script failed");
    const lookupId = lookupOf(thrown);
    if (lookupId) fields += ',"lookupId":' + stringify(lookupId);
    return '{"ok":false,"error":{' + fields + "}}";
  }
  async function call(name, params, envelope = false) {
    const reply = parse(await rpc(name, boundedStringify(params || {})));
    if (!reply.ok) {
      const error = new Error(
        reply.error.error || reply.error.message || reply.error.text || "CUA tool failed"
      );
      Object.assign(error, reply.error);
      throw error;
    }
    return envelope ? reply : reply.value;
  }
  // Only a promise crosses the bridge. The callback and its arguments stay in QuickJS.
  let timerId = 0;
  function schedule(ms) {
    const id = ++timerId;
    const done = rpc("__timer", stringify({ id, ms }));
    return { id, done };
  }
  function pause(ms) {
    return schedule(ms).done;
  }
  // QuickJS has typed arrays but no Web TextEncoder. Keep receipt encoding
  // inside the VM, subject to the same memory and execution limits as the script.
  class TextEncoder {
    get encoding() {
      return "utf-8";
    }
    encode(input = "") {
      const text = `${input}`;
      const bytes = new Uint8Array(text.length * 3);
      const { written } = this.encodeInto(text, bytes);
      return bytes.slice(0, written);
    }
    encodeInto(input, bytes) {
      if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected a Uint8Array");
      let read = 0,
        written = 0;
      for (const char of `${input}`.toWellFormed()) {
        const point = char.codePointAt(0);
        const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
        if (written + size > bytes.length) break;
        if (size === 1) bytes[written++] = point;
        else {
          const prefix = size === 2 ? 0xc0 : size === 3 ? 0xe0 : 0xf0;
          bytes[written++] = prefix | (point >> ((size - 1) * 6));
          for (let shift = (size - 2) * 6; shift >= 0; shift -= 6)
            bytes[written++] = 0x80 | ((point >> shift) & 0x3f);
        }
        read += char.length;
      }
      return { read, written };
    }
  }
  Object.defineProperties(globalThis, {
    TextEncoder: { value: TextEncoder },
    setTimeout: {
      value(callback, ms = 0, ...args) {
        if (typeof callback !== "function") throw new GuestError("setTimeout requires a function");
        const { id, done } = schedule(ms);
        done.then(() => callback(...args)).catch((error) => rpc("__timer_error", failureResult(error)));
        return id;
      }
    },
    clearTimeout: {
      value(id) {
        if (Number.isSafeInteger(id)) rpc("__clear_timer", stringify({ id }));
      }
    }
  });
  function optionsFor(options, fields) {
    const selected = {};
    for (const field of fields) if (options[field] !== undefined) selected[field] = options[field];
    return selected;
  }
  function requiredText(value, hint) {
    if (typeof value !== "string" || !value.trim())
      throw Object.assign(new GuestError(hint), {
        errorCode: "invalid_argument",
        dispatchStatus: "not_sent"
      });
    return value;
  }
  function observationRequired(value = {}) {
    return Object.assign(
      new GuestError("Fresh observation required before further input; do not resend the previous action"),
      {
        errorCode: "observation_required",
        dispatchStatus: value.dispatchStatus || "not_sent",
        ...(value.targetCheck && { targetCheck: value.targetCheck }),
        next: "observe",
        requiresObservation: true
      }
    );
  }
  function waited(value, options) {
    if (value.status !== "condition_met" && options.allowTimeout !== true)
      throw Object.assign(new GuestError("CUA wait condition was not met"), {
        errorCode: "wait_timeout",
        status: value.status,
        ...(value.requiresObservation && { requiresObservation: true }),
        ...(value.timeoutReason ? { timeoutReason: value.timeoutReason } : {}),
        dispatchStatus: "not_sent"
      });
    return value;
  }
  class Window {
    constructor(sessionId) {
      this.sessionId = requiredText(
        sessionId,
        "Missing window sessionId. Use cua.computer.use(session.sessionId) with a current session from cua.computer.status() or select a window first."
      );
      this.observation = null;
      this.requiresObservation = false;
    }
    async observe(options = {}) {
      this.observation = null;
      this.requiresObservation = true;
      const value = await call("computer_observe", {
        sessionId: this.sessionId,
        ...optionsFor(options, ["maxElements", "cursor"])
      });
      this.observation = value;
      this.requiresObservation = false;
      return value;
    }
    async act(action, options = {}) {
      if (this.requiresObservation && action.type !== "restore") throw observationRequired();
      if (!this.observation && action.type !== "restore") await this.observe();
      const observationId = action.type === "restore" ? undefined : this.observation?.observationId;
      this.observation = null;
      this.requiresObservation = true;
      const value = await call("computer_act", {
        sessionId: this.sessionId,
        observationId,
        action,
        ...optionsFor(options, ["after"])
      });
      // The tool follows a window the action opened; later calls use its session.
      if (value.followedWindow?.sessionId) this.sessionId = value.followedWindow.sessionId;
      this.observation = value.observation || null;
      if (action.type === "restore") return value;
      this.requiresObservation = Boolean(value.requiresObservation);
      if (this.requiresObservation) this.observation = null;
      return value;
    }
    async wait(condition, options = {}) {
      this.observation = null;
      this.requiresObservation = true;
      const value = await call("computer_wait", {
        sessionId: this.sessionId,
        condition,
        ...optionsFor(options, ["timeoutMs"])
      });
      this.observation = value.observation || null;
      this.requiresObservation = !this.observation;
      if (value.requiresObservation) throw observationRequired(value);
      return waited(value, options);
    }
    async release() {
      this.observation = null;
      this.requiresObservation = true;
      return call("computer_release", { sessionId: this.sessionId });
    }
  }
  function locatorTarget(kind, value, options = {}) {
    const { settings, rest } = splitInput(
      options,
      kind === "role" ? ["name", "nth", "exact"] : ["nth", "exact"]
    );
    if (
      ownKeys(rest).length ||
      (hasOwn(settings, "exact") && typeof settings.exact !== "boolean") ||
      (kind === "testId" && settings.exact === false)
    )
      invalidTarget(
        "Use name for roles, exact:false for partial names, labels or text, and zero-based nth for a known match. Test IDs are exact."
      );
    if (hasOwn(settings, "name"))
      requiredText(settings.name, "Use a nonempty name string. For a substring use exact:false.");
    return {
      kind,
      ...(kind === "role" ? { role: value } : { text: value }),
      ...optionsFor(settings, ["name", "nth"]),
      ...(settings.exact === false ? { exact: false } : {})
    };
  }
  // JSON drops non-serializable properties. Check the optional constraints before
  // crossing the bridge so a narrow request cannot become a broader one.
  function checkLocator(target) {
    if (!target) return;
    if (hasOwn(target, "frameId")) requiredText(target.frameId, "Use a frame ID from the page observation.");
    for (const atom of [target, ...(Array.isArray(target.scope) ? target.scope : [])]) {
      if (!atom || typeof atom !== "object") continue;
      if (hasOwn(atom, "name"))
        requiredText(atom.name, "Use a nonempty name string. For a substring use exact:false.");
      if (ownKeys(atom).some((key) => ["undefined", "symbol", "function"].includes(typeof atom[key])))
        invalidTarget("Missing locator value. Check the name, frame ID and zero-based nth.");
    }
  }
  function isolatedAction(action, options) {
    if (
      !action ||
      typeof action !== "object" ||
      !options ||
      typeof options !== "object" ||
      ownKeys(action).some((key) => action[key] === undefined)
    )
      invalidTarget("Missing browser action or option value.");
    checkLocator(action.target);
    const input = { ...action };
    for (const key of ownKeys(options)) {
      if (key === "timeoutMs" || key === "observation" || key === "observationId") continue;
      const supported =
        action.type === "click" ? clickKeys.includes(key) : action.type === "click_at" && key === "button";
      if (!supported || options[key] === undefined || (hasOwn(action, key) && action[key] !== options[key]))
        invalidTarget(
          "Unsupported or conflicting action option. Locator clicks accept button, double, desiredChecked and expectDownload."
        );
      input[key] = options[key];
    }
    return input;
  }
  const waitKeys = ["state", "count", "timeoutMs", "observation", "allowTimeout"];
  class Locator {
    constructor(tab, target) {
      this.tab = tab;
      this.target = target;
    }
    nth(index) {
      return new Locator(this.tab, { ...this.target, nth: index });
    }
    locator(target) {
      checkLocator(this.target);
      const { scope = [], frameId, ...atom } = this.target;
      if (hasOwn(target, "scope") || (frameId && hasOwn(target, "frameId") && frameId !== target.frameId))
        invalidTarget("Chain locators inside one frame. Set the scope on the outer locator.");
      return new Locator(this.tab, { ...target, scope: [...scope, atom], ...(frameId ? { frameId } : {}) });
    }
    getByRole(role, options) {
      return this.locator(locatorTarget("role", role, options));
    }
    getByLabel(text, options) {
      return this.locator(locatorTarget("label", text, options));
    }
    getByText(text, options) {
      return this.locator(locatorTarget("text", text, options));
    }
    getByTestId(text, options) {
      return this.locator(locatorTarget("testId", text, options));
    }
    click(options = {}) {
      return this.tab.act({ type: "click", target: this.target }, options);
    }
    fill(value, options = {}) {
      return this.tab.act({ type: "fill", target: this.target, value }, options);
    }
    press(key, options = {}) {
      return this.tab.act({ type: "press", target: this.target, key }, options);
    }
    select(value, options = {}) {
      return this.tab.act({ type: "select", target: this.target, value }, options);
    }
    async #read(type, read, options) {
      const { settings, rest } = splitInput(options, ["timeoutMs"]);
      if (ownKeys(rest).length) invalidTarget("Reads accept only timeoutMs. Narrow the locator first.");
      const result = await this.tab.wait(
        { type, target: this.target, read },
        { ...settings, observation: "none" }
      );
      if (type === "text") {
        if (
          !Array.isArray(result.texts) ||
          result.texts.some((t) => typeof t !== "string") ||
          (read === "innerText" && result.texts.length !== 1)
        )
          invalidTarget("Missing page text. Observe and confirm the target.");
        return read === "innerText" ? result.texts[0] : result.texts;
      }
      if (typeof result.fieldValue !== (read === "value" ? "string" : "boolean"))
        invalidTarget("Missing field state. Observe the page and confirm the target.");
      return result.fieldValue;
    }
    inputValue(options = {}) {
      return this.#read("field", "value", options);
    }
    isChecked(options = {}) {
      return this.#read("field", "checked", options);
    }
    innerText(options = {}) {
      return this.#read("text", "innerText", options);
    }
    allInnerTexts(options = {}) {
      return this.#read("text", "allInnerTexts", options);
    }
    allTextContents(options = {}) {
      return this.#read("text", "allTextContents", options);
    }
    async count() {
      const value = await this.tab.wait({ type: "count", target: this.target }, { observation: "none" });
      return value.count;
    }
    async waitFor(options = {}) {
      const { settings, rest } = splitInput(options, waitKeys);
      if (ownKeys(rest).length || (hasOwn(settings, "state") && hasOwn(settings, "count")))
        invalidTarget("Use one state or count with timeoutMs, observation and allowTimeout.");
      const condition = hasOwn(settings, "count")
        ? { type: "count", target: this.target, value: settings.count }
        : {
            type: "element",
            target: this.target,
            state: hasOwn(settings, "state") ? settings.state : "visible"
          };
      return this.tab.wait(condition, settings);
    }
  }
  // A cheap read or action returns the current tab/frame inventory. Never
  // carry pixels, coordinates or old page text over from a previous capture.
  function tabFeedback(value, pending = false) {
    if (value.observationStatus !== "omitted") return value.observation || null;
    if (!Array.isArray(value.frames) || !Array.isArray(value.pages)) return null;
    return {
      pageId: value.pageId,
      pages: value.pages,
      frameId: value.frameId,
      frames: value.frames,
      framesTruncated: value.framesTruncated,
      observationMode: value.observationMode,
      observationStatus: value.observationStatus,
      requiresObservation: pending || value.requiresObservation === true
    };
  }
  class Tab {
    constructor(pageId, observation = null, frameId) {
      this.pageId = requiredText(
        pageId,
        "Missing isolated pageId. Use cua.browser.use(tab.pageId) with a page from cua.browser.open()."
      );
      this.observation = observation;
      this.frameId = frameId;
      this.requiresObservation = false;
    }
    async observe(options = {}) {
      this.observation = null;
      const wasRequired = this.requiresObservation;
      this.requiresObservation = true;
      const value = await call("browser_observe", {
        pageId: this.pageId,
        ...(this.frameId ? { frameId: this.frameId } : {}),
        ...optionsFor(options, ["timeoutMs", "observation", "frameId"])
      });
      this.observation = value.observationStatus === "omitted" ? tabFeedback(value, wasRequired) : value;
      this.requiresObservation =
        value.requiresObservation === true || (value.observationStatus === "omitted" ? wasRequired : false);
      return value;
    }
    async act(action, options = {}) {
      if (this.requiresObservation) throw observationRequired();
      action = isolatedAction(action, options);
      const observationId = hasOwn(options, "observationId")
        ? requiredText(
            options.observationId,
            "Use a fresh screenshot observationId or omit it to use the last screenshot."
          )
        : this.observation?.observationId;
      this.observation = null;
      this.requiresObservation = true;
      const value = await call("browser_act", {
        pageId: this.pageId,
        action,
        ...(action.target?.frameId || this.frameId
          ? { frameId: action.target?.frameId || this.frameId }
          : {}),
        ...(["click_at", "drag", "scroll"].includes(action.type) && observationId ? { observationId } : {}),
        ...optionsFor(options, ["timeoutMs", "observation"])
      }).catch((error) => {
        // A corrected locator resolves against the live page. Never reuse old
        // pixels or retry input when dispatch or feedback remains uncertain.
        if (error.dispatchStatus === "not_sent" && error.requiresObservation === false)
          this.requiresObservation = false;
        throw error;
      });
      this.observation = tabFeedback(value);
      if (value.requiresObservation) throw observationRequired(value);
      this.requiresObservation = false;
      return value;
    }
    goto(url, options = {}) {
      return this.act({ type: "navigate", url }, options);
    }
    clickAt(x, y, options = {}) {
      return this.act({ type: "click_at", x, y }, options);
    }
    drag(from, to, options = {}) {
      return this.act({ type: "drag", from, to }, options);
    }
    scroll(x, y, deltaX, deltaY, options = {}) {
      return this.act({ type: "scroll", x, y, deltaX, deltaY }, options);
    }
    // Role shorthand uses the same host locator and action checks as chained calls.
    #resolve(query) {
      if (query instanceof Locator) {
        if (query.tab.pageId !== this.pageId || (this.frameId && query.target.frameId !== this.frameId))
          invalidTarget("Use a locator on this tab and frame.");
        return this.locator(query.target);
      }
      const { settings, rest } = splitInput(query, ["within"]);
      if (hasOwn(settings, "within")) {
        const container = settings.within;
        if (hasOwn(rest, "scope") || !container || typeof container !== "object" || Array.isArray(container))
          invalidTarget("Use one within container or an explicit scope.");
        rest.scope = [{ kind: "role", ...container }];
      }
      return this.locator({ kind: "role", ...rest });
    }
    async click(query, options) {
      return this.#resolve(query).click(options);
    }
    async fill(query, value, options) {
      return this.#resolve(query).fill(value, options);
    }
    async press(query, key, options) {
      return this.#resolve(query).press(key, options);
    }
    async select(query, value, options) {
      return this.#resolve(query).select(value, options);
    }
    async waitFor(query, options = {}) {
      if (query instanceof Locator) return this.#resolve(query).waitFor(options);
      const { settings, rest } = splitInput(query, waitKeys);
      const extra = splitInput(options, waitKeys);
      if (
        ownKeys(extra.rest).length ||
        ownKeys(extra.settings).some((key) => hasOwn(settings, key) && settings[key] !== extra.settings[key])
      )
        invalidTarget("Use one set of wait options with a role or locator.");
      return this.#resolve(rest).waitFor({ ...settings, ...extra.settings });
    }
    async wait(condition, options = {}) {
      if (
        condition.type === "count" &&
        hasOwn(condition, "value") &&
        (!Number.isSafeInteger(condition.value) || condition.value < 0)
      )
        invalidTarget("Use a nonnegative integer for count.");
      checkLocator(condition.target);
      const wasRequired = this.requiresObservation;
      this.observation = null;
      this.requiresObservation = true;
      const value = await call("browser_wait", {
        pageId: this.pageId,
        condition,
        ...(condition.target?.frameId || this.frameId
          ? { frameId: condition.target?.frameId || this.frameId }
          : {}),
        ...optionsFor(options, ["timeoutMs", "observation"])
      }).catch((error) => {
        // A failed read cannot clear an earlier uncertain action. A definite
        // locator miss, by itself, is safe to correct on the current page.
        if (error.dispatchStatus === "not_sent" && error.requiresObservation === false)
          this.requiresObservation = wasRequired;
        throw error;
      });
      this.observation = tabFeedback(value, wasRequired);
      this.requiresObservation =
        value.requiresObservation === true ||
        (wasRequired && (!value.observation || value.observationStatus === "omitted"));
      return waited(value, options);
    }
    close() {
      this.observation = null;
      this.requiresObservation = true;
      return call("browser_close", { pageId: this.pageId });
    }
    frame(frameId) {
      return new Tab(
        this.pageId,
        null,
        requiredText(frameId, "Use tab.frame(frame.frameId) from the observed frames.")
      );
    }
    locator(target) {
      if (target === "body") target = { kind: "body" };
      if (typeof target === "string")
        invalidTarget(
          "Use getByRole, getByLabel, getByText or getByTestId. Only 'body' is accepted for a page text read."
        );
      if (this.frameId && hasOwn(target, "frameId") && this.frameId !== target.frameId)
        invalidTarget("Conflicting frame IDs. Bind the intended frame before locating the control.");
      return new Locator(this, { ...target, ...(this.frameId ? { frameId: this.frameId } : {}) });
    }
    getByRole(role, options) {
      return this.locator(locatorTarget("role", role, options));
    }
    getByLabel(text, options) {
      return this.locator(locatorTarget("label", text, options));
    }
    getByText(text, options) {
      return this.locator(locatorTarget("text", text, options));
    }
    getByTestId(text, options) {
      return this.locator(locatorTarget("testId", text, options));
    }
  }
  // Some scripts follow the outer tool's result.value convention. Keep it out
  // of the JSON output and preserve any field value supplied by the browser.
  function chromeResult(payload, metadata) {
    const view = { ...payload, ...metadata };
    if (!hasOwn(view, "value"))
      Object.defineProperty(view, "value", { value: metadata ? { ...view } : payload });
    return view;
  }
  // Only the next working observation in this cell can use a click as evidence.
  let lastButton;
  // A fresh handle may still use the original ID after a named form edit.
  // Remember only the verified link and field name, never its contents.
  let editedField;
  function matchingButton(snapshot, button) {
    const controls = snapshot.controls;
    if (!button.name || !controls || snapshot.coverage?.matches > controls.length) return;
    const matches = controls.filter(
      (c) => c.role === "button" && c.name === button.name && c.row === button.row
    );
    if (matches.length === 1 && !matches[0].ambiguous) return matches[0];
  }
  function invalidTarget(message) {
    throw Object.assign(new GuestError(message), {
      errorCode: "invalid_argument",
      dispatchStatus: "not_sent"
    });
  }
  const targetKeys = ["role", "name", "row", "nth", "within", "scope", "query", "exact", "id", "elementId"];
  // A control returned by observe() carries state alongside its ID. Its checked
  // state is evidence, never a request to toggle or set the checkbox.
  const controlInfo = [
    "tag",
    "type",
    "context",
    "disabled",
    "focused",
    "checked",
    "expanded",
    "selected",
    "selectedOptions",
    "options",
    "optionsTruncated",
    "ambiguous"
  ];
  const clickKeys = ["desiredChecked", "expectDownload", "button", "double"];
  function normalizeTarget(value) {
    return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : value;
  }
  function controlTarget(target) {
    if (!target || typeof target !== "object" || Array.isArray(target))
      invalidTarget("Use a control ID or a target object with role, name, row, within or nth.");
    const { role, exact = false, nth, id = target.elementId, query, within, scope } = target;
    const observed = id !== undefined && role && typeof target.name === "string";
    for (const key of ownKeys(target)) {
      if (observed && controlInfo.includes(key)) continue;
      if (key === "checked") invalidTarget("Use desiredChecked to request a checkbox state.");
      if (!targetKeys.includes(key) || target[key] === undefined || target[key] === null)
        invalidTarget(
          "Unknown or empty constraint. Use a control ID, role, name, row, within, scope, exact, query or nth."
        );
    }
    const name = normalizeTarget(target.name),
      row = normalizeTarget(target.row);
    const hasFilter = [
      role,
      name,
      row,
      nth,
      within,
      query?.role,
      query?.name,
      query?.row,
      query?.within
    ].some((field) => field !== undefined);
    if (
      (role !== undefined && (typeof role !== "string" || !role.trim())) ||
      (name !== undefined && (typeof name !== "string" || (!name && id === undefined))) ||
      (row !== undefined && (typeof row !== "string" || !row)) ||
      (nth !== undefined && (!Number.isSafeInteger(nth) || nth < 0)) ||
      typeof exact !== "boolean" ||
      (scope !== undefined && !scope) ||
      (within !== undefined && !within) ||
      (query !== undefined &&
        (typeof query !== "object" || ownKeys(query).some((key) => query[key] === undefined))) ||
      (id !== undefined && (typeof id !== "string" || !id.trim())) ||
      (target.elementId !== undefined && id !== target.elementId) ||
      (!hasFilter && id === undefined)
    )
      invalidTarget("Use one control ID or a target with role, name, row, within or zero-based nth.");
    if (
      (scope && query?.scope && scope !== query.scope) ||
      (within && query?.within && (within.role !== query.within.role || within.name !== query.within.name))
    )
      invalidTarget("Conflicting target and query scopes. Specify one scope and one within container.");
    return { role, name, row, exact, nth, id, query, within, scope, hasFilter };
  }
  function splitInput(options, keys) {
    if (!options || typeof options !== "object" || Array.isArray(options))
      invalidTarget("Use an options object. Omit it to use the default action.");
    const settings = {},
      rest = Object.create(null);
    for (const key of ownKeys(options)) {
      const value = options[key];
      if (!keys.includes(key)) rest[key] = value;
      else if (value === undefined) invalidTarget("Missing value for " + key);
      else settings[key] = value;
    }
    return { settings, rest };
  }
  // A page in the user's Chrome through the Formicand extension. Controls are found by name in
  // the latest observation; any input makes that observation stale.
  class ChromePage {
    #revision = 0;
    // A denied working-field read invalidates IDs but sends no input. Only a
    // fresh named lookup on this copy may recover that specific failure.
    #fieldMiss;
    #duplicateWait;
    #lookup;
    #readSource(pageId, request) {
      const original = new ChromePage(pageId);
      original.pageKind = "source";
      return original.observe(request);
    }
    #lookupError(errorCode, message) {
      const error = Object.assign(new GuestError(message), { errorCode, dispatchStatus: "not_sent" });
      if (this.#lookup && this.#lookup.pageId === this.pageId && this.#lookup.snapshot === this.snapshot)
        rememberLookup(error, this.#lookup.id);
      return error;
    }
    constructor(pageId) {
      this.pageId = requiredText(
        pageId,
        "Missing Chrome pageId. Use cua.chrome.use(tab.pageId) with a listed tab or a working page ID."
      );
      this.snapshot = null;
      this.requiresObservation = false;
    }
    async observe(options = {}, poll = false, pollFloor = 0) {
      const { settings: request, rest } = splitInput(options, ["query", "target", "cursor", "groupName"]);
      if (ownKeys(rest).length || (request.cursor !== undefined && ownKeys(request).length !== 1))
        invalidTarget("Use query, target or groupName for an observation. To continue, pass only cursor.");
      if (request.target === "source") {
        // A read of the linked original cannot refresh the working snapshot or its input permissions.
        if (this.pageKind === "working" && this.sourcePageId)
          return this.#readSource(this.sourcePageId, request);
        if (request.query === undefined && request.cursor === undefined) request.query = { read: "text" };
      }
      if (request.query) {
        // Omit the default exact mode for compatibility with older extensions.
        request.query = parse(boundedStringify(request.query));
        if (!request.target && request.query?.exact === true && request.query.name)
          delete request.query.exact;
      }
      const query = request.cursor
        ? request.cursor === this.snapshot?.nextCursor
          ? this.observedQuery
          : null
        : (request.query ?? {});
      const field = !request.target && request.query?.read === "value";
      const revision = ++this.#revision;
      const previous = this.snapshot;
      const pending = this.requiresObservation;
      const linked =
        field &&
        !pending &&
        !this.pageKind &&
        !request.cursor &&
        !query.within &&
        editedField &&
        this.pageId === editedField.sourcePageId &&
        query.name === editedField.name
          ? editedField
          : undefined;
      const pageId = linked ? linked.pageId : this.pageId;
      if (field || request.target) editedField = undefined;
      const fieldMiss = this.#fieldMiss;
      this.#fieldMiss = undefined;
      this.#duplicateWait = undefined;
      const button = lastButton?.page === this && !request.target ? lastButton : undefined;
      lastButton = undefined;
      this.snapshot = null;
      this.#lookup = undefined;
      this.requiresObservation = true;
      const read = async (pauseMs, observation = request, floor = pollFloor) => {
        const { value, lookupId } = await call(
          pauseMs ? "__poll_observe" : "browser_handoff",
          {
            operation: "observe",
            ...(pauseMs && { pauseMs }),
            ...(pauseMs && floor && { pollFloor: floor }),
            pageId,
            ...observation
          },
          true
        );
        const bound = button ?? fieldMiss;
        if (bound && (value.pageKind !== "working" || value.pageId !== bound.pageId))
          throw observationRequired();
        let snapshot;
        try {
          snapshot = parse(value.text);
        } catch {
          snapshot = { text: value.text };
        }
        return { value, snapshot, lookupId };
      };
      const justClicked = button && poll === false && !request.cursor && button.at + 250 > Date.now();
      const settling =
        justClicked &&
        (!query?.read || query.read === "text") &&
        !query?.role &&
        !query?.name &&
        !query?.within;
      let first = settling ? Math.max(0, button.at + 32 - Date.now()) : poll;
      if (
        justClicked &&
        field &&
        query.name &&
        query.exact !== false &&
        query.scope !== "document" &&
        query.limit === undefined
      ) {
        // A field read can race a detail view opening. Look for the same control
        // without sampling its value. Never retry a denied or ambiguous read.
        const lookup = { ...query };
        delete lookup.read;
        const { snapshot: view } = await read(
          Math.max(1, button.at + 32 - Date.now()),
          { ...request, query: lookup },
          32
        );
        const coverage = view?.coverage;
        if (coverage?.matches === 0 && !coverage.scanLimited && !coverage.ambiguousWithin) {
          first = Math.max(1, button.at + 250 - Date.now());
          pollFloor = 32;
        }
      }
      let observed;
      try {
        observed = await read(first);
      } catch (error) {
        if (
          request.cursor &&
          revision === this.#revision &&
          error.errorCode === "stale_cursor" &&
          error.dispatchStatus === "not_sent" &&
          this.pageId === pageId
        ) {
          this.snapshot = previous;
          this.requiresObservation = pending;
        }
        // After a rebind the handle may not yet know it is a copy. Follow
        // exactly one verified link, without consuming a working-page gate.
        if (
          request.target === "source" &&
          !this.pageKind &&
          error.errorCode === "source_required" &&
          error.dispatchStatus === "not_sent" &&
          !error.requiresObservation &&
          error.sourcePageId &&
          error.sourcePageId !== pageId
        ) {
          const original = await this.#readSource(error.sourcePageId, request);
          this.pageKind = "working";
          this.sourcePageId = original.pageId;
          this.requiresObservation = pending;
          return original;
        }
        if (
          field &&
          this.pageKind === "working" &&
          (!pending || (fieldMiss && fieldMiss.pageId === pageId)) &&
          error.errorCode === "field_unreadable" &&
          error.dispatchStatus === "not_sent" &&
          !error.requiresObservation
        )
          this.#fieldMiss = { pageId, within: query.within };
        throw error;
      }
      let { value, snapshot, lookupId } = observed;
      // Recheck at most once. With no prior text, the same unique button is
      // the only sign of the old view. A disabled button can signal work in progress.
      if (settling && snapshot && !snapshot.coverage?.scanLimited && !snapshot.coverage?.ambiguousWithin) {
        const match = matchingButton(snapshot, button);
        const unchanged = button.text ? snapshot.text === button.text : Boolean(match);
        if (match?.disabled || unchanged)
          ({ value, snapshot, lookupId } = await read(
            Math.max(1, button.at + (match?.disabled ? 500 : 250) - Date.now())
          ));
      }
      if (
        field &&
        (value.pageKind !== "working" ||
          value.pageId !== pageId ||
          (linked && value.sourcePageId !== linked.sourcePageId) ||
          typeof snapshot?.value !== "string")
      )
        throw Object.assign(new GuestError("No verified working field value"), {
          errorCode: "working_page_required",
          dispatchStatus: "not_sent",
          requiresObservation: true
        });
      if (
        editedField &&
        (value.pageId !== editedField.pageId || value.sourcePageId !== editedField.sourcePageId)
      )
        editedField = undefined;
      const identity = optionsFor(value, [
        "pageKind",
        "sourcePageId",
        "stateOrigin",
        "urlDiverged",
        "fieldReadHint"
      ]);
      if (
        request.target === "source" &&
        (value.pageKind !== "source" || (value.pageId !== undefined && value.pageId !== this.pageId))
      )
        throw Object.assign(new GuestError("No verified source observation"), {
          errorCode: "source_required",
          dispatchStatus: "not_sent"
        });
      if (value.pageId) this.pageId = value.pageId;
      this.sourcePageId = value.sourcePageId;
      this.pageKind = value.pageKind;
      this.observedQuery = field ? { ...query, scope: "viewport" } : query;
      const metadata = { ...identity, pageId: this.pageId };
      this.snapshot =
        this.pageKind === "working" ? chromeResult(snapshot, metadata) : { ...snapshot, ...metadata };
      if (lookupId) this.#lookup = { id: lookupId, pageId: this.pageId, snapshot: this.snapshot };
      // A single field cannot settle an uncertain action.
      this.requiresObservation = field && pending;
      if (field && fieldMiss) this.#fieldMiss = { pageId, within: query.within };
      return this.snapshot;
    }
    async find(query = {}, poll = false, pollFloor = 0) {
      // Row names describe both list items and table rows. Filter the same
      // control.row as click(), without guessing a container role in the DOM.
      const { row: raw, ...criteria } = query;
      const row = normalizeTarget(raw);
      if (hasOwn(query, "row") && (typeof row !== "string" || !row || criteria.read === "value"))
        invalidTarget("Use a full row name for controls. Read field values directly with observe().");
      let snapshot = await this.observe({ query: criteria }, poll, pollFloor);
      let controls = snapshot.controls || [];
      if (row !== undefined) {
        if (this.snapshot !== snapshot) throw observationRequired();
        const coverage = snapshot.coverage;
        if (
          coverage?.ambiguousWithin ||
          coverage?.scanLimited ||
          coverage?.matches > controls.length ||
          (coverage?.matches === undefined && snapshot.truncated)
        ) {
          this.requiresObservation = true;
          throw this.#lookupError(
            "ambiguous_target",
            "Incomplete row results. Narrow by name, role or within and observe again."
          );
        }
        controls = controls.filter((control) => control.row === row);
        snapshot = chromeResult({
          ...snapshot,
          controls,
          coverage: { ...coverage, matches: controls.length }
        });
        this.snapshot = snapshot;
        this.observedQuery = { ...this.observedQuery, row };
        if (this.#lookup) this.#lookup.snapshot = snapshot;
      }
      return { ...snapshot, count: snapshot.coverage?.matches ?? controls.length, controls };
    }
    wait(ms) {
      return pause(ms);
    }
    async waitFor(query = {}, options = {}) {
      // These fields belong to the wait, never to the browser's observation query.
      const { timeoutMs, checked, allowTimeout, ...criteria } = query;
      const wait = { timeoutMs, checked, allowTimeout, ...options };
      const timeout = wait.timeoutMs ?? 5000;
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000)
        throw new GuestError("waitFor timeoutMs must be 1 to 30000");
      const end = Date.now() + timeout;
      let poll = 0;
      const budgetInterval = Math.ceil(timeout / 40);
      for (;;) {
        const found = await this.find(criteria, poll, budgetInterval);
        const ambiguous = found.count > 1 || found.coverage?.ambiguousWithin || found.controls[0]?.ambiguous;
        const unique =
          found.count === 1 && found.controls.length === 1 && !found.coverage?.scanLimited && !ambiguous;
        if (
          unique &&
          !found.controls[0]?.disabled &&
          (wait.checked === undefined || found.controls[0]?.checked === wait.checked)
        )
          return { ...found, status: "condition_met" };
        if (ambiguous) {
          this.requiresObservation = true;
          if (
            found.count > 1 &&
            criteria.name &&
            !criteria.within &&
            !criteria.row &&
            criteria.exact !== false &&
            wait.checked === undefined
          )
            this.#duplicateWait = {
              pageId: this.pageId,
              role: criteria.role,
              name: criteria.name,
              scope: criteria.scope
            };
          return { ...found, status: "ambiguous_target", requiresObservation: true };
        }
        const remaining = end - Date.now();
        if (remaining <= 0) {
          this.requiresObservation = true;
          return waited({ ...found, status: "timeout", requiresObservation: true }, wait);
        }
        // Once located, a control can become enabled or checked quickly.
        // Spread very long waits across the cell's host-call budget.
        const ceiling = Math.max(unique ? 150 : 500, budgetInterval);
        poll = Math.min(poll ? poll * 2 : 55, ceiling, remaining);
      }
    }
    async control(target) {
      const miss = this.#fieldMiss;
      // Adding a container to the same name performs a new scoped observation
      // below. It cannot reuse the ambiguous snapshot or settle a state wait.
      const wait = this.#duplicateWait;
      const narrowing =
        wait &&
        wait.pageId === this.pageId &&
        target?.within &&
        target.role === wait.role &&
        target.name === wait.name &&
        target.scope === wait.scope &&
        target.exact !== false &&
        target.nth === undefined &&
        target.query === undefined &&
        target.id === undefined &&
        target.elementId === undefined;
      if (
        this.requiresObservation &&
        !narrowing &&
        (!miss || miss.pageId !== this.pageId || typeof target?.name !== "string")
      )
        throw observationRequired();
      if (typeof target === "string") return requiredText(target, "Use a nonempty control ID.");
      const { role, name, row, exact, nth, id, query, within, scope, hasFilter } = controlTarget(target);
      // An ID by itself also works across handles, just like the string form.
      if (!hasFilter && !this.snapshot && !scope && !query) return id;
      const explicit = within || scope || query;
      if (explicit) {
        await this.find(
          query
            ? { ...optionsFor(target, ["scope", "within"]), ...query }
            : optionsFor(target, ["role", "name", "within", "scope", "exact"])
        );
      } else if (miss) {
        await this.find({ scope: "viewport", within: miss.within, role, name, exact });
      } else if (!this.snapshot) await this.observe();
      if (this.pageKind === "source") throw observationRequired();
      const matchesTarget = (control) =>
        (id === undefined || control.id === id) &&
        (row === undefined || control.row === row) &&
        (role === undefined || control.role === role || control.tag === role) &&
        (name === undefined || (exact ? control.name === name : String(control.name || "").includes(name)));
      let matches = (this.snapshot.controls || []).filter(matchesTarget);
      const previous = this.observedQuery;
      const clipped = this.snapshot.coverage?.matches > this.snapshot.controls?.length;
      // A find/waitFor snapshot can exclude a sibling. Retry only the read, once,
      // keeping container and viewport boundaries.
      if (
        id === undefined &&
        !explicit &&
        !miss &&
        previous &&
        previous.read !== "region" &&
        previous.read !== "regionList" &&
        !this.snapshot.coverage?.ambiguousWithin &&
        ((exact && name && clipped) ||
          (!matches.length && (name || role) && (previous.name || previous.role)))
      ) {
        await this.find({
          scope: previous.scope ?? "document",
          within: previous.within,
          ...(previous.row && { row: row ?? previous.row }),
          role,
          ...(exact && { name })
        });
        matches = (this.snapshot.controls || []).filter(matchesTarget);
      }
      const index = nth === undefined ? 0 : nth;
      const coverage = this.snapshot.coverage;
      const partial = coverage?.scanLimited || coverage?.matches > this.snapshot.controls?.length;
      if (id !== undefined && !matches.length)
        throw this.#lookupError("element_not_found", "Control ID or details no longer match. Observe again.");
      if (coverage?.ambiguousWithin || (partial && nth === undefined && id === undefined))
        throw this.#lookupError("ambiguous_target", "Target range incomplete or ambiguous; narrow the query");
      if (row !== undefined && !matches.length)
        throw this.#lookupError(
          "element_not_found",
          "No control in the requested row. Check control.row or narrow the query with within."
        );
      if (nth === undefined && matches.length > 1 && matches.some((control) => control.row))
        throw this.#lookupError(
          "ambiguous_target",
          matches.length +
            " controls match " +
            stringify(target) +
            '. Inspect control.row and use within:{role:"row",name:control.row} (role:"listitem" for lists), or use a fresh control ID.'
        );
      if (!matches[index] || (nth === undefined && matches.length > 1))
        throw this.#lookupError(
          matches.length ? "ambiguous_target" : "element_not_found",
          (matches.length ? "Several controls match " : "No control matches ") +
            stringify(target) +
            (matches.length
              ? ": " +
                matches
                  .slice(0, 8)
                  .map((control) => control.role + " " + stringify(control.name))
                  .join(", ") +
                ". Narrow by role, exact name, within or zero-based nth in the latest matches."
              : " in the latest observation")
        );
      if (!matches[index].id || matches[index].disabled || matches[index].ambiguous)
        throw this.#lookupError("target_unavailable", "Target is disabled or ambiguous");
      return matches[index].id;
    }
    async input(fields) {
      if (this.requiresObservation) throw observationRequired();
      lastButton = undefined;
      let fieldName;
      if (fields.operation === "fill" || fields.operation === "select")
        fieldName = this.snapshot?.controls?.find((c) => c.id === fields.elementId)?.name;
      else if (
        fields.operation === "click" &&
        fields.desiredChecked !== undefined &&
        editedField &&
        editedField.pageId === this.pageId &&
        editedField.sourcePageId === this.sourcePageId
      )
        fieldName = editedField.name;
      editedField = undefined;
      const inputPage = this.pageId;
      const clicked =
        fields.operation === "click" &&
        !fields.expectDownload &&
        !fields.double &&
        (!fields.button || fields.button === "left") &&
        fields.desiredChecked === undefined &&
        this.pageKind === "working" &&
        this.snapshot?.controls?.find((c) => c.id === fields.elementId && c.role === "button");
      const button = clicked && {
        page: this,
        pageId: this.pageId,
        text: this.snapshot.text,
        name: clicked.name,
        row: clicked.row
      };
      this.snapshot = null;
      this.#lookup = undefined;
      this.requiresObservation = true;
      try {
        const result = await call("browser_handoff", { ...fields, pageId: this.pageId });
        if (result.pageId) this.pageId = result.pageId;
        this.requiresObservation = Boolean(result.requiresObservation);
        if (
          fieldName &&
          result.dispatchStatus === "sent" &&
          !this.requiresObservation &&
          result.pageKind === "working" &&
          result.pageId === inputPage &&
          result.sourcePageId &&
          result.sourcePageId === this.sourcePageId &&
          result.valueMatchesInput !== false
        )
          editedField = { pageId: inputPage, sourcePageId: result.sourcePageId, name: fieldName };
        if (
          button &&
          result.dispatchStatus === "sent" &&
          !this.requiresObservation &&
          this.pageId === button.pageId
        )
          lastButton = { ...button, at: Date.now() };
        return result;
      } catch (error) {
        if (error.dispatchStatus === "not_sent" && !error.requiresObservation)
          this.requiresObservation = false;
        throw error;
      }
    }
    async act(operation, target, value) {
      const elementId = await this.control(target);
      return this.input({ operation, elementId, ...(value === undefined ? {} : { value }) });
    }
    async click(target, options = {}) {
      const { settings, rest } = splitInput(options, clickKeys);
      if (ownKeys(rest).length)
        invalidTarget(
          "Click options are desiredChecked, expectDownload, button and double. Put the control first."
        );
      if (target && typeof target === "object") {
        const inline = splitInput(target, clickKeys);
        target = inline.rest;
        for (const key of ownKeys(inline.settings)) {
          if (hasOwn(settings, key) && settings[key] !== inline.settings[key])
            invalidTarget("Conflicting click option: " + key);
          settings[key] = inline.settings[key];
        }
      }
      const elementId = await this.control(target);
      return this.input({ operation: "click", elementId, ...settings });
    }
    async #optionalTarget(fields, args, key) {
      // Never turn a missing or malformed locator into input at the current focus.
      if (!args.length) return this.input(fields);
      if (args.length > 1) invalidTarget("Put target and action options in one object.");
      const options = typeof args[0] === "string" ? { target: args[0] } : args[0];
      const { settings, rest } = splitInput(options, [key]);
      const nested = hasOwn(rest, "target");
      const count = ownKeys(rest).length;
      if (nested && count > 1) invalidTarget("Use either target or inline control fields.");
      const elementId = count ? await this.control(nested ? rest.target : rest) : undefined;
      return this.input({ ...fields, elementId, ...settings });
    }
    press(keys, ...options) {
      return this.#optionalTarget({ operation: "press", keys }, options, "repeat");
    }
    scroll(direction, ...options) {
      return this.#optionalTarget({ operation: "scroll", direction }, options, "amount");
    }
    fill(target, value) {
      return this.act("fill", target, value);
    }
    async select(target, choice) {
      // Only unwrap a single option value. Never guess from labels or indexes.
      let value = choice;
      if (choice && typeof choice === "object" && ownKeys(choice).length === 1) {
        const field = getDescriptor(choice, "value");
        if (field && hasOwn(field, "value")) value = field.value;
      }
      if (typeof value !== "string")
        throw Object.assign(new GuestError("select(target, value) expects a string or {value: string}"), {
          errorCode: "invalid_argument",
          dispatchStatus: "not_sent"
        });
      return this.act("select", target, value);
    }
    // Without a target the page's web terminal or focused editor receives the text.
    paste(text, ...options) {
      return this.#optionalTarget({ operation: "paste", text }, options, "enter");
    }
    show() {
      return this.input({ operation: "show" });
    }
  }
  Object.defineProperty(globalThis, "state", { value: {}, writable: false, configurable: false });
  Object.defineProperty(globalThis, "cua", {
    value: Object.freeze({
      computer: Object.freeze({
        wait: pause,
        status: (options = {}) => call("computer_status", optionsFor(options, ["requestId"])),
        openApp: (params) => call("computer_open_app", params),
        discover: () => call("computer_discover", {}),
        async select(params) {
          const value = await call("computer_select", params);
          if (!value.session || !value.session.sessionId)
            throw new Error("computer_select did not return a session");
          const win = new Window(value.session.sessionId);
          win.observation = value.observation || null;
          win.requiresObservation = Boolean(value.requiresObservation);
          win.restoreId = value.session.restoreId;
          return win;
        },
        use: (sessionId) => new Window(sessionId)
      }),
      browser: Object.freeze({
        list: () => call("browser_observe", { list: true }),
        async open(url, options = {}) {
          const value = await call("browser_open", { url, ...options });
          if (!value.pageId) throw new Error("browser_open did not return a pageId");
          return new Tab(value.pageId, value);
        },
        use: (pageId) => new Tab(pageId)
      }),
      chrome: Object.freeze({
        async list(options = {}) {
          return chromeResult(await call("browser_handoff", { ...options, operation: "list" }));
        },
        async open(url, options = {}) {
          const value = await call("browser_handoff", { ...options, operation: "open", url });
          if (!value.pageId) throw new Error("browser_handoff open did not return a pageId");
          return new ChromePage(value.pageId);
        },
        use: (pageId) => new ChromePage(pageId)
      }),
      emitImage: (imageRef) => call("__emit_image", { imageRef })
    }),
    writable: false,
    configurable: false
  });
  Object.defineProperty(globalThis, "console", {
    value: Object.freeze({
      log: (...args) => print(boundedStringify(args)),
      info: (...args) => print(boundedStringify(args)),
      warn: (...args) => print(boundedStringify(args))
    }),
    writable: false,
    configurable: false
  });
  // Capture JSON builtins so a cell cannot replace host-result parsing or serialization.
  Object.defineProperty(globalThis, "__cuaResult", {
    value(result) {
      lastButton = undefined;
      return boundedStringify(result);
    },
    writable: false,
    configurable: false
  });
  Object.defineProperty(globalThis, "__cuaFailure", {
    value: failureResult,
    writable: false,
    configurable: false
  });
  delete globalThis.__cuaRpc;
  delete globalThis.__cuaPrint;
}
