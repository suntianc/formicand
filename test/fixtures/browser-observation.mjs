import assert from "node:assert/strict";
import { verifyModalScope } from "./browser-modal.mjs";

// Called with the actual installed extension and a private Chromium profile.
export async function verifySourceRead({ execute, front, worker, context }) {
  const source = (await execute({ operation: "list" })).pages.find(
    (page) => page.url === front.url() && page.pageKind === "source"
  );
  assert.ok(source);
  const read = (query) => execute({ operation: "observe", pageId: source.pageId, target: "source", query });
  await front.evaluate(() => {
    document.body.innerHTML = `<p>Visible original</p>
    <label>Notes<textarea>private unsaved text</textarea></label>
    <div contenteditable="true" aria-label="Draft area">editable secret</div>
    <select aria-label="Original choice"><option value="secret">Original option</option></select>
    <input type="password" aria-label="Login" value="password secret">
    <input autocomplete="one-time-code" aria-label="Code" value="otp secret">
    <input type="tel" autocomplete="cc-number" aria-label="Card" value="card secret">
    <input aria-label="Duplicate" value="first secret">
    <input aria-label="Duplicate" value="second secret">
    <input aria-label="Hidden" style="display:none" value="hidden secret">
    <input aria-label="Key" name="api-key" value="key secret">
    <input aria-label="Private" aria-secret="true" value="protected secret">
    <div data-private>section secret</div>
    <div aria-label="Mixed field" contenteditable="true">Open <span style="opacity:0">private secret</span></div>
    <div id="within">Selected <strong>across</strong> two nodes</div>
    <p id="redaction">Visible <span data-sensitive>protected secret</span> tail</p>
    <div style="position:absolute;top:9999px">outside secret</div>
    <iframe srcdoc="<input aria-label='Nested' value='nested secret'>"></iframe>`;
    document.querySelector("textarea").focus();
    window.touches = [];
    for (const kind of ["input", "change", "click", "focusin", "beforeinput", "submit"])
      addEventListener(kind, () => touches.push(kind), true);
  });
  await front.frameLocator("iframe").getByLabel("Nested").waitFor({ state: "attached" });
  await front.waitForLoadState("load");
  await worker.evaluate(() => {
    globalThis.sourceEffects = [];
    for (const [api, method] of [
      ["debugger", "attach"],
      ["permissions", "request"],
      ["tabs", "create"],
      ["tabs", "update"]
    ]) {
      const real = chrome[api][method].bind(chrome[api]);
      chrome[api][method] = (...args) => {
        sourceEffects.push(method);
        return real(...args);
      };
    }
  });
  const before = context.pages().length;
  const snapshot = await read({});
  assert.ok(snapshot.ok, JSON.stringify(snapshot));
  assert.match(snapshot.text, /Visible original/);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|private unsaved|elementId|shotId/);
  const fields = await read({ role: "textbox", limit: 50 });
  assert.equal(fields.errorCode, "source_unreadable");
  assert.equal(fields.dispatchStatus, "not_sent");
  assert.match(fields.text, /read:.*value.*name/);
  assert.doesNotMatch(JSON.stringify(fields), /secret|private unsaved|elementId|shotId/);
  const value = await read({ read: "value", name: "Notes" });
  assert.equal(JSON.parse(value.text).value, "private unsaved text");
  const editable = await read({ read: "value", name: "Draft area" });
  assert.equal(JSON.parse(editable.text).value, "editable secret");
  for (const name of [
    "Duplicate",
    "Hidden",
    "Card",
    "Code",
    "Login",
    "Key",
    "Nested",
    "Private",
    "Mixed field",
    "Original choice"
  ]) {
    const response = await read({ read: "value", name });
    assert.equal(response.ok, false, name);
    assert.equal(response.dispatchStatus, "not_sent");
    assert.doesNotMatch(JSON.stringify(response), /secret|private unsaved/);
  }
  assert.deepEqual(
    await front.evaluate(() => [document.activeElement.localName, document.activeElement.value, touches]),
    ["textarea", "private unsaved text", []]
  );
  await front.evaluate(() => {
    const node = document.querySelector("p").firstChild;
    getSelection().setBaseAndExtent(node, 0, node, 7);
  });
  assert.equal(JSON.parse((await read({ read: "selection" })).text).text, "Visible");
  const selectText = async (selector) => {
    await front.evaluate((css) => {
      const parent = document.querySelector(css);
      getSelection().setBaseAndExtent(parent.firstChild, 0, parent.lastChild, parent.lastChild.length);
    }, selector);
    return read({ read: "selection" });
  };
  assert.equal(JSON.parse((await selectText("#within")).text).text, "Selected across two nodes");
  const protectedRange = await selectText("#redaction");
  assert.equal(protectedRange.ok, false);
  assert.doesNotMatch(JSON.stringify(protectedRange), /secret/);
  // Split a surrogate pair at the character limit and at the escaped JSON size limit.
  const notes = front.getByLabel("Notes");
  for (const prefix of ["x".repeat(3999), '"'.repeat(2559)]) {
    await notes.evaluate((field, value) => (field.value = value), prefix + "🦊" + '"'.repeat(1500));
    const long = await read({ read: "value", name: "Notes" });
    assert.ok(long.ok, long.text);
    const sample = JSON.parse(long.text);
    assert.equal(sample.truncated, true);
    assert.ok(sample.value.isWellFormed());
    assert.equal(sample.value, prefix);
  }
  await notes.evaluate((field) => (field.value = "private unsaved text"));
  await verifySourceRows(front, read);
  assert.equal(context.pages().length, before);
  assert.deepEqual(await worker.evaluate(() => sourceEffects), []);
  assert.deepEqual(await worker.evaluate(() => activations), []);

  // Reload after an actual sample, before the extension can return it. The
  // URL stays the same and the previous document's unsaved value must vanish.
  await worker.evaluate(() => {
    const original = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async (request, ...args) => {
      const output = await original.call(chrome.scripting, request, ...args);
      if (request.args?.[0]?.read === "value") {
        chrome.scripting.executeScript = original;
        await chrome.tabs.reload(request.target.tabId);
      }
      return output;
    };
  });
  const stale = await read({ read: "value", name: "Notes" });
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.errorCode, "source_changed");
  assert.doesNotMatch(JSON.stringify(stale), /private unsaved text/);
}

// A row in the original tab answers to its own header, as it does in a working tab.
async function verifySourceRows(front, read) {
  await front.evaluate(() => {
    const table = document.createElement("table");
    table.id = "orders";
    table.innerHTML = [120, 121]
      .map(
        (n) =>
          `<tr><th scope="row">Order ${n}</th><td>00${n}</td><td>${n - 100} days <i data-private>secret</i></td>` +
          `<td><input aria-label="Remark" value="draft ${n}"></td></tr>`
      )
      .join("");
    document.body.prepend(table);
  });
  const within = { role: "row", name: "Order 120" };
  const row = await read({ within });
  assert.ok(row.ok, row.text);
  assert.equal(JSON.parse(row.text).text, "Order 120\n00120\n20 days");
  const remark = await read({ read: "value", name: "Remark", within });
  assert.equal(JSON.parse(remark.text).value, "draft 120");
  const refused = async (name) => {
    const response = await read({ within: { role: "row", name } });
    assert.equal(response.errorCode, "source_unreadable", name);
    assert.equal(response.dispatchStatus, "not_sent");
    assert.match(response.text, /within/);
    assert.doesNotMatch(response.text, /days|draft|secret/);
  };
  // Neither part of the header nor a value from another column names the row.
  for (const name of ["Order 12", "00120", "Order 999"]) await refused(name);
  await front.evaluate(() => {
    document.querySelector("#orders tr:last-child th").textContent = "Order 120";
  });
  await refused("Order 120");
  await front.evaluate(() => document.querySelector("#orders").remove());
}

async function verifyWorkingFields(tab, run, inspect) {
  await tab.evaluate(() => {
    document.body.innerHTML = `
      <section aria-label="Left"><textarea aria-label="Notes">left draft</textarea></section>
      <section aria-label="Right"><input aria-label="Notes" value="right draft"></section>
      <input aria-label="Login" type="password" value="secret">
      <input aria-label="Card" autocomplete="cc-number" value="secret">
      <input aria-label="Code" value="928521">
      <input aria-label="Hidden" hidden value="secret">
      <input aria-label="Other" data-private value="secret">
      <button>View   request 401</button><button>View request 402</button>`;
    document.querySelector("textarea").focus();
    window.changed = [];
    for (const kind of ["input", "change", "click", "focusin", "beforeinput", "submit"])
      addEventListener(kind, () => changed.push(kind), true);
  });
  const partial = { role: "button", name: "request  40", exact: false };
  const both = await inspect({ query: { ...partial, limit: 1 } });
  assert.equal(both.coverage.matches, 2);
  assert.equal(both.controls.length, 1);
  assert.equal((await inspect({ cursor: both.nextCursor })).controls[0].name, "View request 402");
  assert.equal((await inspect({ query: { ...partial, exact: true } })).coverage.matches, 0);
  for (const name of ["Notes", "Not", "Login", "Card", "Code", "Hidden", "Other"]) {
    const denied = await run({ operation: "observe", query: { read: "value", name } });
    assert.equal(denied.ok, false, name);
    assert.equal(denied.dispatchStatus, "not_sent");
    assert.doesNotMatch(JSON.stringify(denied), /secret|928521|draft/);
  }
  const snapshot = await inspect({});
  assert.doesNotMatch(JSON.stringify(snapshot), /left draft|right draft|secret|928521/);
  const value = { read: "value", name: "Notes", within: { role: "region", name: "Right" } };
  assert.equal((await inspect({ query: value })).value, "right draft");
  await tab.evaluate(() => {
    const group = document.createElement("section");
    group.setAttribute("aria-label", "Choices");
    group.innerHTML = `
      <select aria-label="Priority"><option value="normal">Regular</option><option value="urgent">Express</option></select>
      <select multiple aria-label="Many"><option selected value="secret">Many</option></select>
      <select aria-label="Private choice"><option data-private value="private-id">Private</option></select>
      <select aria-label="API key"><option value="secret">Protected</option></select>
      <select aria-label="Covered"><option hidden value="private-id">Hidden</option></select>
      <select aria-label="Hidden group"><optgroup label="A" style="display:none"><option value="private-id">One</option></optgroup></select>
      <select aria-label="Credential"><option value="api-key=blocked">Default</option></select>
      <select aria-label="Repeated"><option value="secret">One</option></select>
      <select aria-label="Repeated"><option value="secret">Two</option></select>`;
    document.body.prepend(group);
  });
  const priority = { read: "value", name: "Priority" };
  assert.equal((await inspect({ query: priority })).value, "normal");
  await tab.getByLabel("Priority").evaluate((el) => (el.value = "urgent"));
  const within = { role: "region", name: "Choices" };
  assert.equal((await inspect({ query: { ...priority, role: "combobox", within } })).value, "urgent");
  for (const name of [
    "Many",
    "Private choice",
    "API key",
    "Covered",
    "Hidden group",
    "Credential",
    "Repeated"
  ]) {
    const denied = await run({ operation: "observe", query: { read: "value", name } });
    assert.equal(denied.errorCode, "field_unreadable", name);
    assert.equal(denied.dispatchStatus, "not_sent");
    assert.doesNotMatch(JSON.stringify(denied), /secret|private-id|blocked/);
  }
  await tab.locator('[aria-label="Choices"]').evaluate((group) => group.remove());
  assert.deepEqual(await tab.evaluate(() => [document.activeElement.localName, changed]), ["textarea", []]);
  // A click sets up trusted input and can enable Chrome's background focus emulation.
  const old = snapshot.controls.find((c) => c.name === "View request 401");
  const stale = await run({ operation: "click", elementId: old.id });
  assert.equal(stale.dispatchStatus, "not_sent");
  assert.equal(stale.ok, false);
  assert.equal(await tab.evaluate(() => document.activeElement.localName), "textarea");
  assert.ok(await tab.evaluate(() => changed.every((kind) => kind === "focusin")));
}

async function verifyControlOrder(tab, run, inspect) {
  await tab.evaluate(() => {
    document.body.innerHTML = `<ul>
      <li aria-label="North"><button>Open</button></li>
      <li aria-label="South"><button>Open</button></li>
      <li aria-label="West"><button>Open</button></li>
    </ul>`;
    window.hits = [];
    for (const button of document.querySelectorAll("button"))
      button.onclick = () => hits.push(button.parentElement.getAttribute("aria-label"));
  });
  const query = { role: "button", name: "Open" };
  const labels = (page) => page.controls.map((c) => c.row);
  const initial = await inspect({ query });
  assert.deepEqual(labels(initial), ["North", "South", "West"]);
  await tab.getByRole("button").last().focus();
  const complete = await inspect({});
  assert.deepEqual(labels(complete), labels(initial));
  assert.equal(complete.controls[2].focused, true);
  const result = await run({ operation: "click", elementId: complete.controls[0].id });
  assert.equal(result.dispatchStatus, "sent", result.text);
  assert.deepEqual(await tab.evaluate(() => hits), ["North"]);
  await tab.getByRole("button").last().focus();
  assert.deepEqual(labels(await inspect({ query })), labels(initial));
  const limited = await inspect({ query: { ...query, limit: 1 } });
  assert.deepEqual(labels(limited), ["West"]);
  assert.deepEqual(labels(await inspect({ cursor: limited.nextCursor })), ["North"]);
  const exact = await inspect({ query: { ...query, within: { role: "listitem", name: "South" } } });
  assert.deepEqual(labels(exact), ["South"]);
}

export async function verifyWorkingPage({ execute, tab, pageId }) {
  const run = (fields) => execute({ pageId, ...fields });
  const inspect = async (fields) => {
    const result = await run({ operation: "observe", ...fields });
    assert.equal(result.ok, true, result.text);
    assert.ok(JSON.stringify(result).length <= 12000, "serialized observation exceeded the model budget");
    return JSON.parse(result.text);
  };
  await verifyWorkingFields(tab, run, inspect);
  await verifyModalScope(tab, run, inspect, pageId);
  await verifyControlOrder(tab, run, inspect);
  await tab.evaluate(() => {
    document.body.innerHTML = `<div id="settings">
     <input type="checkbox" aria-label="Mixed">
     <button disabled>Unavailable</button><button aria-expanded="false">Expand</button>
     <select aria-label="Color"><option>Red</option><option selected>Blue</option></select>
     <textarea aria-label="Name"></textarea><div id="host"></div>
     <iframe srcdoc="<button onclick='parent.hits.push(321)'>Frame button</button>"></iframe>
     <iframe sandbox srcdoc="<button>Private frame</button>"></iframe>
     <div role="grid" aria-rowcount="240"></div>
   </div>`;
    window.hits = [];
    document.querySelector("[aria-label=Mixed]").indeterminate = true;
    const root = document.querySelector("#host").attachShadow({ mode: "open" });
    root.innerHTML = "<button>Shadow button</button>";
    root.firstChild.onclick = () => hits.push(123);
    for (let i = 1; i <= 120; i++) {
      const row = document.createElement("div");
      row.setAttribute("role", "row");
      row.setAttribute("aria-label", "Order " + i);
      row.style.height = "36px";
      row.innerHTML = `<span>Order ${i}</span><input aria-label="Notify" type="checkbox">`;
      row.querySelector("input").onclick = () => hits.push(i);
      document.querySelector('[role="grid"]').append(row);
    }
    document.body.append(document.createTextNode('正文"\\'.repeat(25000)));
  });
  await tab.frameLocator("iframe").first().getByRole("button").waitFor({ state: "attached" });
  const scope = "document";
  const target = { scope, role: "checkbox", name: "Notify", within: { role: "row", name: "Order 120" } };
  const ctrl = async (query) => {
    const view = await inspect({ query });
    assert.equal(view.controls.length, 1, JSON.stringify(view.controls.slice(0, 2)));
    return view.controls[0];
  };
  const byName = (name) => ctrl({ scope, name });
  await tab.evaluate(() => {
    const region = document.createElement("section");
    region.setAttribute("aria-label", "Toolbar");
    region.innerHTML = `<div style="display:contents">
      <button>Direct</button>
      <span style="display:contents"></span>
      <div style="width:0;height:0;overflow:visible"><button>Overflow</button></div>
      <div data-private style="display:contents"><button>Secret</button></div>
      <div inert style="display:contents"><button>Inert</button></div>
      <div aria-hidden="true" style="display:contents"><button>Hidden</button></div>
      <span data-sensitive style="display:contents"></span>
    </div>`;
    for (const host of region.querySelectorAll("span"))
      host.attachShadow({ mode: "open" }).innerHTML =
        "<button>" + (host.hasAttribute("data-sensitive") ? "Private shadow" : "Tools") + "</button>";
    document.body.prepend(region);
  });
  const toolbar = await inspect({
    query: { scope, role: "button", within: { role: "region", name: "Toolbar" } }
  });
  assert.deepEqual(
    toolbar.controls.map((c) => c.name),
    ["Direct", "Tools", "Overflow"]
  );
  const shadow = await byName("Tools");
  assert.ok(shadow.context);
  await tab.locator("section").evaluate((section) => section.setAttribute("data-private", ""));
  assert.equal((await run({ operation: "click", elementId: shadow.id })).dispatchStatus, "not_sent");
  await tab.locator("section").evaluate((section) => section.remove());
  const state = await inspect({ query: { scope: "viewport" } });
  assert.equal(
    state.controls.some((c) => c.row === "Order 120"),
    false
  );
  assert.ok(state.coverage.crossOriginFrames > 0);
  assert.equal((await byName("Mixed")).checked, "mixed");
  assert.equal((await byName("Unavailable")).disabled, true);
  assert.equal((await byName("Expand")).expanded, false);
  assert.deepEqual((await byName("Color")).selectedOptions, ["Blue"]);
  for (const name of ["Shadow button", "Frame button"]) {
    const control = await byName(name);
    assert.ok(control.context);
    const result = await run({ operation: "click", elementId: control.id });
    assert.equal(result.dispatchStatus, "sent", result.text);
  }
  assert.deepEqual(await tab.evaluate(() => hits.splice(0)), [123, 321]);
  const fill = await run({ operation: "fill", elementId: (await byName("Name")).id, value: "roundtrip" });
  assert.equal(fill.valueMatchesInput, true, JSON.stringify(fill));
  assert.equal(await tab.getByLabel("Name").inputValue(), "roundtrip");
  const named = await byName("Name");
  assert.equal(named.focused, true);
  assert.equal(Object.hasOwn(named, "value"), false);

  const query = { scope, role: "checkbox", name: "Notify", limit: 25 };
  let page = await inspect({ query });
  assert.equal(page.controls.length, 25);
  assert.ok(page.nextCursor);
  const stale = page.nextCursor;
  await tab.evaluate(() => {
    const grid = document.querySelector('[role="grid"]');
    grid.prepend(grid.lastChild);
  });
  assert.equal((await run({ operation: "observe", cursor: stale })).errorCode, "stale_cursor");
  await tab.evaluate(() => {
    const grid = document.querySelector('[role="grid"]');
    grid.append(grid.firstChild);
  });
  page = await inspect({ query });
  const rows = [];
  for (let i = 0; i < 10; i++) {
    rows.push(...page.controls.map((c) => c.row));
    if (!page.nextCursor) break;
    page = await inspect({ cursor: page.nextCursor });
  }
  assert.deepEqual(
    rows,
    Array.from({ length: 120 }, (_, i) => "Order " + (i + 1))
  );
  assert.equal(page.coverage.virtualized, true);
  const ensure = (elementId, desiredChecked = true) => run({ operation: "click", elementId, desiredChecked });
  const first = await ctrl(target);
  assert.equal(first.checked, false);
  const set = await ensure(first.id);
  assert.equal(set.dispatchStatus, "sent", JSON.stringify(set));
  assert.equal(set.checked, true);
  assert.equal(set.check.status, "condition_met");
  const again = await ensure((await ctrl(target)).id);
  assert.equal(again.dispatchStatus, "not_sent");
  assert.equal(again.checked, true);
  assert.equal(again.check.status, "condition_met");
  assert.equal((await ensure((await byName("Mixed")).id)).dispatchStatus, "not_sent");
  // A second row appears only after the observation, before the click.
  const single = await ctrl(target);
  await tab.evaluate(() => {
    const row = document.querySelector('[aria-label="Order 120"]');
    const other = row.cloneNode(true);
    other.id = "late-duplicate";
    row.after(other);
  });
  assert.equal((await ensure(single.id, false)).dispatchStatus, "not_sent");
  await tab.evaluate(() => document.querySelector("#late-duplicate").remove());
  const old = await ctrl(target);
  await tab.evaluate(() =>
    document.querySelector('[aria-label="Order 120"]').setAttribute("aria-label", "Order 999")
  );
  const recycled = await ensure(old.id, false);
  assert.equal(recycled.dispatchStatus, "not_sent");
  assert.equal(recycled.requiresObservation, true);
  await tab.evaluate(() =>
    document.querySelector('[aria-label="Order 999"]').setAttribute("aria-label", "Order 119")
  );
  const duplicates = await inspect({ query: { ...target, within: { role: "row", name: "Order 119" } } });
  assert.equal(duplicates.controls.length, 2);
  assert.equal(duplicates.coverage.ambiguousWithin, true);
  assert.equal((await ensure(duplicates.controls[0].id)).dispatchStatus, "not_sent");
  assert.deepEqual(
    await tab.evaluate(() => [hits, document.querySelectorAll('[role="row"] input:checked').length]),
    [[120], 1]
  );
}

export async function verifyFrameActions({ execute, tab, pageId, worker, uploadPath }) {
  async function act(id, name, operation, fields = {}) {
    const observed = await execute({ operation: "observe", pageId: id, query: { name } });
    assert.ok(observed.ok, observed.text);
    const { controls } = JSON.parse(observed.text);
    assert.equal(controls.length, 1, name);
    assert.match(controls[0].context, /frame:/);
    return execute({ operation, pageId: id, elementId: controls[0].id, ...fields });
  }
  await tab.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.width = 650;
    frame.height = 300;
    frame.srcdoc = `<base href="/folder/" target="_blank">
      <textarea aria-label="Frame notes">seed</textarea>
      <input type="password" aria-label="Private">
      <div contenteditable="true" aria-label="Rich notes">seed</div>
      <input type="file" aria-label="Frame file">
      <button oncontextmenu="window.menu = event">Frame menu</button>
      <a href="detail" onclick="event.preventDefault(); window.clicked = true">Frame detail</a>
      <form onsubmit="event.preventDefault()"><button>Frame submit</button></form>`;
    document.body.replaceChildren(frame);
  });
  const frame = tab.frameLocator("iframe");
  const notes = frame.getByLabel("Frame notes");
  const clickAt = async (name, button) => {
    const shot = await execute({ operation: "screenshot", pageId });
    assert.ok(shot.ok, shot.text);
    const box = await frame.getByRole("button", { name }).boundingBox();
    return execute({
      operation: "click_at",
      pageId,
      shotId: shot.shotId,
      button,
      x: Math.floor(box.x + box.width / 2),
      y: Math.floor(box.y + box.height / 2)
    });
  };
  await notes.evaluate((el) => el.setSelectionRange(1, 3));
  const pasted = await act(pageId, "Frame notes", "paste", { text: "XX" });
  assert.ok(pasted.ok, pasted.text);
  assert.equal(await notes.inputValue(), "sXXd");
  await notes.evaluate((el) => {
    el.focus();
    el.setSelectionRange(4, 4);
  });
  const focusedPaste = await execute({ operation: "paste", pageId, text: "!" });
  assert.ok(focusedPaste.ok, focusedPaste.text);
  assert.equal(await notes.inputValue(), "sXXd!");
  const password = frame.getByLabel("Private");
  await password.evaluate((el) => el.focus());
  const blocked = await execute({ operation: "type", pageId, text: "blocked" });
  assert.equal(blocked.dispatchStatus, "not_sent");
  assert.equal(await password.inputValue(), "");
  const rich = await act(pageId, "Rich notes", "fill", { value: "updated" });
  assert.equal(rich.valueMatchesInput, true, JSON.stringify(rich));
  assert.equal(await frame.getByLabel("Rich notes").innerText(), "updated");
  const uploaded = await act(pageId, "Frame file", "upload", { paths: [uploadPath] });
  assert.ok(uploaded.ok, uploaded.text);
  assert.equal(await frame.getByLabel("Frame file").evaluate((el) => el.files[0].text()), "alpha");
  const menu = await act(pageId, "Frame menu", "click", { button: "right" });
  assert.ok(menu.ok, menu.text);
  assert.equal(await notes.evaluate((el) => el.ownerDocument.defaultView.menu?.defaultPrevented), true);
  await notes.evaluate((el) => (el.ownerDocument.defaultView.menu = undefined));
  const right = await clickAt("Frame menu", "right");
  assert.ok(right.ok, right.text);
  assert.equal(await notes.evaluate((el) => el.ownerDocument.defaultView.menu?.defaultPrevented), true);
  const form = await act(pageId, "Frame submit", "click");
  assert.equal(form.dispatchStatus, "not_sent", form.text);
  assert.equal((await clickAt("Frame submit", "left")).dispatchStatus, "not_sent");
  const [link, detail] = await Promise.all([
    act(pageId, "Frame detail", "click"),
    tab.context().waitForEvent("page")
  ]);
  assert.ok(link.ok, link.text);
  assert.equal(await notes.evaluate((el) => Boolean(el.ownerDocument.defaultView.clicked)), false);
  await detail.waitForURL(new URL("/folder/detail", tab.url()).href);

  // A new working tab can be read even when the debugger is unavailable.
  await worker.evaluate(() => {
    const original = chrome.debugger.attach;
    globalThis.restoreAttach = () => (chrome.debugger.attach = original);
    chrome.debugger.attach = async () => {
      throw Error("debugger unavailable");
    };
  });
  try {
    const url = new URL("/other#fallback", tab.url()).href;
    const opened = await execute({ operation: "open", url });
    assert.ok(opened.ok, opened.text);
    const observed = await execute({ operation: "observe", pageId: opened.pageId });
    assert.ok(observed.ok, observed.text);
    const fallback = tab
      .context()
      .pages()
      .find((page) => page.url() === url);
    assert.ok(fallback);
    await fallback.evaluate(() => {
      document.body.innerHTML = `<iframe srcdoc="<input aria-label='Fallback' oninput='window.trusted=event.isTrusted'>"></iframe>`;
    });
    const field = fallback.frameLocator("iframe").getByLabel("Fallback");
    await field.waitFor({ state: "attached" });
    const fill = await act(opened.pageId, "Fallback", "fill", { value: "without debugger" });
    assert.equal(fill.valueMatchesInput, true, JSON.stringify(fill));
    assert.equal(await field.inputValue(), "without debugger");
    assert.equal(await field.evaluate((el) => el.ownerDocument.defaultView.trusted), false);
  } finally {
    await worker.evaluate(() => restoreAttach());
  }
}
