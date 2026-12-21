import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { BrowserUse } from "../dist/src/kit/browser/browser-use.js";
import { browserFixture, browserTestOptions } from "./browser-fixture.mjs";

const role = (name, role = "button") => ({ kind: "role", role, name });
const error = (code) => (value) => value.errorCode === code && value.dispatchStatus === "not_sent";
async function setup(t) {
  const taskDirectory = await mkdtemp(join(tmpdir(), "formicand-browser-advanced-"));
  const fixture = await browserFixture();
  const controller = new BrowserUse({ taskDirectory, executablePath: chromium.executablePath() });
  t.after(async () => {
    await controller.dispose();
    await fixture.close();
    await rm(taskDirectory, { recursive: true, force: true });
  });
  const opened = await controller.execute("browser_open", { url: `${fixture.url}advanced` });
  return { controller, fixture, opened, pageId: opened.pageId };
}

test(
  "isolated action feedback catches a short request without retrying input or waiting for the whole network",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    const page = controller.context.pages()[0];
    const sent = [];
    await page.route("**/stock", async (route) => {
      sent.push(route.request().postData());
      await delay(55);
      await route.fulfill({ contentType: "text/plain", body: "Stock confirmed" });
    });
    await page.setContent(`<button onclick="check()">Check</button><output>Last result</output>
    <script>
    async function check(){
      const status=document.querySelector("output");
      status.textContent="Checking";
      const reply=await fetch("/stock",{method:"POST",body:"one"});
      status.textContent=await reply.text();
    }
    </script>`);
    const request = page.waitForRequest((r) => r.url().endsWith("/slow"));
    await page.evaluate(() => {
      void fetch("/slow");
    });
    await request;
    const listeners = () =>
      ["request", "requestfinished", "requestfailed"].map((name) => page.listenerCount(name));
    const before = listeners();
    const result = await controller.execute("browser_act", {
      pageId,
      action: { type: "click", target: role("Check") },
      observation: "aria",
      timeoutMs: 1800
    });
    assert.equal(result.dispatchStatus, "sent");
    assert.equal(result.check.status, "not_requested");
    assert.match(result.observation.ariaSnapshot, /Stock confirmed/);
    assert.deepEqual(sent, ["one"]);
    const shot = await controller.execute("browser_observe", { pageId, observation: "screenshot" });
    const box = await page.locator("button").boundingBox();
    const point = await controller.execute("browser_act", {
      pageId,
      observationId: shot.observationId,
      action: { type: "click_at", x: box.x + 5, y: box.y + 5 },
      observation: "aria",
      timeoutMs: 1800
    });
    assert.match(point.observation.ariaSnapshot, /Stock confirmed/);
    assert.deepEqual(sent, ["one", "one"]);
    assert.deepEqual(listeners(), before);
  }
);

test(
  "isolated tab listing only includes live pages in its Task and preserves input evidence",
  browserTestOptions,
  async (t) => {
    const { controller, pageId, fixture, opened } = await setup(t);
    const root = await mkdtemp(join(tmpdir(), "formicand-empty-browser-"));
    const other = new BrowserUse({ taskDirectory: root, executablePath: join(root, "absent") });
    t.after(async () => {
      await other.dispose();
      await rm(root, { recursive: true, force: true });
    });
    const list = () => controller.execute("browser_observe", { list: true });
    assert.deepEqual(await other.execute("browser_observe", { list: true }), { pages: [] });
    for (const invalid of [
      {},
      { list: true, pageId },
      { list: true, frameId: "other" },
      { list: true, observation: "screenshot" },
      { list: false }
    ]) {
      await assert.rejects(controller.execute("browser_observe", invalid), error("invalid_argument"));
    }
    assert.equal(opened.openedOrder, 1);
    assert.deepEqual(await list(), { pages: [{ pageId, openedOrder: 1, url: opened.url }] });
    await controller.execute("browser_act", {
      pageId,
      observationId: opened.observationId,
      action: { type: "click_at", x: 2, y: 2 },
      observation: "aria"
    });
    const extra = await controller.execute("browser_open", {
      url: fixture.url + "popup",
      observation: "aria"
    });
    assert.deepEqual(
      (await list()).pages.map((p) => p.pageId),
      [pageId, extra.pageId]
    );
    await controller.execute("browser_close", { pageId });
    assert.deepEqual(await list(), { pages: [{ pageId: extra.pageId, openedOrder: 2, url: extra.url }] });
    const duplicate = await controller.execute("browser_open", { url: extra.url, observation: "none" });
    assert.deepEqual((await list()).pages, [
      { pageId: extra.pageId, openedOrder: 2, url: extra.url },
      { pageId: duplicate.pageId, openedOrder: 3, url: extra.url }
    ]);
    assert.equal(
      (await controller.execute("browser_observe", { pageId: extra.pageId, observation: "aria" }))
        .openedOrder,
      2
    );
    await controller.reset();
    assert.deepEqual(await list(), { pages: [] });
  }
);

test(
  "observed table headers and landmark roles work in waits and nested action scopes",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    const page = controller.context.pages()[0];
    await page.setContent(`
      <nav aria-label="Pages"><button onclick="out.textContent='wrong'">Next</button></nav>
      <section role="toolbar" aria-label="Reader"><button onclick="out.textContent='advanced'">Next</button></section>
      <table><tr><th scope="col">Subject</th></tr><tr><th scope="row">Guide</th></tr></table>
      <output id="out"></output>`);
    const observed = await controller.execute("browser_observe", { pageId, observation: "aria" });
    for (const [kind, name] of [
      ["columnheader", "Subject"],
      ["rowheader", "Guide"]
    ]) {
      assert.match(observed.ariaSnapshot, new RegExp(kind + ' "' + name + '"'));
      const waited = await controller.execute("browser_wait", {
        pageId,
        observation: "none",
        condition: { type: "element", state: "visible", target: role(name, kind) }
      });
      assert.equal(waited.status, "condition_met");
    }
    const action = (scope) => ({
      pageId,
      observation: "aria",
      action: { type: "click", target: { ...role("Next"), scope } }
    });
    await assert.rejects(
      controller.execute("browser_act", action([role("Reader", "made-up")])),
      error("invalid_argument")
    );
    await assert.rejects(controller.execute("browser_act", action([])), error("ambiguous_target"));
    const advanced = await controller.execute("browser_act", action([role("Reader", "toolbar")]));
    assert.match(advanced.observation.ariaSnapshot, /advanced/);
  }
);

test(
  "semantic scopes and explicit nth disambiguate without silently choosing a duplicate",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    await assert.rejects(
      controller.execute("browser_act", { pageId, action: { type: "click", target: role("Save") } }),
      error("ambiguous_target")
    );
    const scoped = await controller.execute("browser_act", {
      pageId,
      action: { type: "click", target: { ...role("Save"), scope: [role("Second", "region")] } }
    });
    assert.match(scoped.observation.ariaSnapshot, /Second saved/);
    const indexed = await controller.execute("browser_act", {
      pageId,
      action: { type: "click", target: { ...role("Save"), nth: 0 } }
    });
    assert.match(indexed.observation.ariaSnapshot, /First saved/);
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        timeoutMs: 100,
        action: { type: "click", target: { ...role("Save"), nth: 10 } }
      }),
      error("target_not_found")
    );
    await controller.execute("browser_act", {
      pageId,
      observation: "none",
      action: { type: "click", target: role("Show scope") }
    });
    const waited = await controller.execute("browser_wait", {
      pageId,
      observation: "aria",
      timeoutMs: 1000,
      condition: {
        type: "element",
        state: "visible",
        target: { ...role("Late save"), scope: [role("Late scope", "region")] }
      }
    });
    assert.equal(waited.status, "condition_met");
  }
);

test(
  "observation modes omit unrequested pixels/ARIA and cheap actions continue deliberately",
  browserTestOptions,
  async (t) => {
    const { controller, pageId, fixture } = await setup(t);
    const cheapOpen = await controller.execute("browser_open", { url: fixture.url, observation: "none" });
    assert.equal(cheapOpen.observationStatus, "omitted");
    assert.equal(cheapOpen.observationId, undefined);
    assert.equal(cheapOpen.capturedAt, undefined);
    assert.equal(cheapOpen.image, undefined);
    assert.equal(cheapOpen.ariaSnapshot, undefined);
    const aria = await controller.execute("browser_observe", { pageId, observation: "aria" });
    assert.ok(aria.ariaSnapshot);
    assert.equal(aria.image, undefined);
    assert.equal(aria.observationId, undefined);
    const screenshot = await controller.execute("browser_observe", { pageId, observation: "screenshot" });
    assert.ok(screenshot.image && screenshot.observationId);
    assert.equal(screenshot.ariaSnapshot, undefined);
    for (const nth of [0, 1]) {
      const cheap = await controller.execute("browser_act", {
        pageId,
        observation: "none",
        action: { type: "click", target: { ...role("Save"), nth } }
      });
      assert.equal(cheap.observation, undefined);
      assert.equal(cheap.observationStatus, "omitted");
      assert.equal(cheap.requiresObservation, false);
    }
    assert.match(
      (await controller.execute("browser_observe", { pageId, observation: "aria" })).ariaSnapshot,
      /Second saved/
    );
  }
);

test(
  "a label around a select excludes the option text and stays within the requested region",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    const select = (region) =>
      controller.execute("browser_act", {
        pageId,
        timeoutMs: 1000,
        observation: "aria",
        action: {
          type: "select",
          target: { kind: "label", text: "Sort by", scope: [role(region, "region")] },
          value: "size"
        }
      });
    await assert.rejects(select("First"), error("target_not_found"));
    assert.match((await select("Settings")).observation.ariaSnapshot, /Sorting size/);
  }
);

test(
  "right clicks never activate the default button and double clicks deliver two trusted clicks",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    const click = (options) =>
      controller.execute("browser_act", {
        pageId,
        observation: "aria",
        action: { type: "click", target: { ...role("Save"), nth: 1 }, ...options }
      });
    const menu = await click({ button: "right" });
    assert.equal(menu.dispatchStatus, "sent");
    assert.match(menu.observation.ariaSnapshot, /Window clicks 0/);
    assert.doesNotMatch(menu.observation.ariaSnapshot, /Second saved/);
    const twice = await click({ double: true });
    assert.match(twice.observation.ariaSnapshot, /Window clicks 2/);
    assert.match(twice.observation.ariaSnapshot, /Second saved/);
  }
);

test(
  "guarded clicks set checkbox and switch state once and never guess at a mixed or unrelated target",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    const set = (target, desiredChecked, extra = {}) =>
      controller.execute("browser_act", {
        pageId,
        observation: "aria",
        action: { type: "click", target, desiredChecked, ...extra }
      });
    const box = role("Show sizes", "checkbox");
    await assert.rejects(set(box, true, { expectDownload: true }), error("invalid_argument"));
    await assert.rejects(set(box, true, { button: "right" }), error("invalid_argument"));
    await assert.rejects(set(box, true, { double: true }), error("invalid_argument"));
    await assert.rejects(set(role("Show scope"), true), error("invalid_target"));
    await assert.rejects(set(role("All items", "checkbox"), false), error("invalid_target"));
    for (const [target, desired, count] of [
      [box, false, 1],
      [role("Sync", "switch"), true, 2]
    ]) {
      const changed = await set(target, desired);
      assert.equal(changed.dispatchStatus, "sent");
      assert.equal(changed.checked, desired);
      assert.deepEqual(changed.check, { kind: "checked", status: "condition_met" });
      const again = await set(target, desired);
      assert.equal(again.dispatchStatus, "not_sent");
      assert.equal(again.dispatched, false);
      assert.equal(again.checked, desired);
      assert.deepEqual(again.check, changed.check);
      assert.ok(again.observation.ariaSnapshot.includes("Window clicks " + count));
    }
    await assert.rejects(
      set(role("Locked", "checkbox"), true),
      (err) => err.dispatchStatus !== "not_sent" && err.requiresObservation
    );
    const listed = await controller.execute("browser_observe", { list: true });
    assert.ok(listed.pages.some((p) => p.pageId === pageId));
    await assert.rejects(set(box, true), error("observation_required"));
    const after = await controller.execute("browser_observe", { pageId, observation: "aria" });
    assert.match(after.ariaSnapshot, /Window clicks 3/);
  }
);

test(
  "a frame scopes both input and waits, even when the main page has a matching button",
  browserTestOptions,
  async (t) => {
    const { controller, pageId, opened } = await setup(t);
    const frameId = opened.frames.find((entry) => entry.name === "editor").frameId;
    const inFrame = { pageId, frameId, observation: "aria" };
    const firstSave = { type: "click", target: { ...role("Save"), nth: 0 } };
    const saved = await controller.execute("browser_act", { ...inFrame, action: firstSave });
    assert.match(saved.observation.ariaSnapshot, /Frame saved/);
    const waited = await controller.execute("browser_wait", {
      ...inFrame,
      condition: { type: "element", target: { kind: "text", text: "Frame saved" }, state: "visible" },
      timeoutMs: 500
    });
    assert.equal(waited.status, "condition_met");
    await assert.rejects(
      controller.execute("browser_act", { ...inFrame, frameId: "detached", action: firstSave }),
      error("frame_not_found")
    );
    const main = await controller.execute("browser_observe", { pageId, observation: "aria" });
    assert.doesNotMatch(main.ariaSnapshot, /First saved/);
    // An explicit locator can still target the parent while observing the child.
    const parent = await controller.execute("browser_act", {
      ...inFrame,
      action: { ...firstSave, target: { ...firstSave.target, frameId: main.frameId } }
    });
    assert.match(parent.observation.ariaSnapshot, /Frame saved/);
    assert.match(
      (await controller.execute("browser_observe", { pageId, observation: "aria" })).ariaSnapshot,
      /First saved/
    );
  }
);

test(
  "iframe IDs explicitly select a frame and cannot cross pages or survive detach",
  browserTestOptions,
  async (t) => {
    const { controller, pageId, opened, fixture } = await setup(t);
    const frame = opened.frames.find((entry) => entry.name === "editor");
    assert.ok(frame?.frameId);
    const selected = await controller.execute("browser_act", {
      pageId,
      frameId: frame.frameId,
      observation: "aria",
      action: { type: "click", target: { ...role("Save"), frameId: frame.frameId } }
    });
    assert.match(selected.observation.ariaSnapshot, /Frame saved/);
    const other = await controller.execute("browser_open", { url: `${fixture.url}advanced` });
    await assert.rejects(
      controller.execute("browser_act", {
        pageId: other.pageId,
        action: { type: "click", target: { ...role("Save"), frameId: frame.frameId } }
      }),
      error("frame_not_found")
    );
    await controller.execute("browser_act", {
      pageId,
      action: { type: "click", target: role("Remove frame") }
    });
    await assert.rejects(
      controller.execute("browser_observe", { pageId, frameId: frame.frameId }),
      error("frame_not_found")
    );
  }
);

test(
  "viewport canvas input consumes fresh screenshot IDs, including cheap semantic actions",
  browserTestOptions,
  async (t) => {
    const { controller, pageId, opened, fixture } = await setup(t);
    const clicked = await controller.execute("browser_act", {
      pageId,
      observationId: opened.observationId,
      action: { type: "click_at", x: 50, y: 330 }
    });
    assert.match(clicked.observation.ariaSnapshot, /Canvas clicked/);
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        observationId: opened.observationId,
        action: { type: "click_at", x: 50, y: 330 }
      }),
      error("stale_observation")
    );
    const dragged = await controller.execute("browser_act", {
      pageId,
      observationId: clicked.observation.observationId,
      action: { type: "drag", from: { x: 50, y: 330 }, to: { x: 180, y: 390 } }
    });
    assert.match(dragged.observation.ariaSnapshot, /Drag ended/);
    const scrolled = await controller.execute("browser_act", {
      pageId,
      observationId: dragged.observation.observationId,
      action: { type: "scroll", x: 50, y: 330, deltaX: 0, deltaY: 120 }
    });
    assert.match(scrolled.observation.ariaSnapshot, /Wheel 120/);
    await controller.execute("browser_act", {
      pageId,
      observation: "none",
      action: { type: "click", target: { ...role("Save"), nth: 0 } }
    });
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        observationId: scrolled.observation.observationId,
        action: { type: "click_at", x: 50, y: 330 }
      }),
      error("stale_observation")
    );
    const fresh = await controller.execute("browser_observe", { pageId });
    const other = await controller.execute("browser_open", { url: `${fixture.url}advanced` });
    await assert.rejects(
      controller.execute("browser_act", {
        pageId: other.pageId,
        observationId: fresh.observationId,
        action: { type: "click_at", x: 50, y: 330 }
      }),
      error("stale_observation")
    );
  }
);

test(
  "coordinate credentials expire and reject changed viewport/navigation before input",
  browserTestOptions,
  async (t) => {
    const { controller, pageId, opened, fixture } = await setup(t);
    // Age the recorded capture rather than making this regression wait 30 seconds.
    controller.observations.get(pageId).at -= 30_001;
    const click = { type: "click_at", x: 50, y: 330 };
    await assert.rejects(
      controller.execute("browser_act", { pageId, observationId: opened.observationId, action: click }),
      error("stale_observation")
    );
    const fresh = await controller.execute("browser_observe", { pageId });
    const actualPage = controller.context.pages()[0];
    await actualPage.setViewportSize({ width: 900, height: 700 });
    await assert.rejects(
      controller.execute("browser_act", { pageId, observationId: fresh.observationId, action: click }),
      error("stale_observation")
    );
    const resized = await controller.execute("browser_observe", { pageId });
    assert.equal(resized.width, 900);
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        observationId: resized.observationId,
        action: { ...click, x: 950 }
      }),
      error("invalid_argument")
    );
    await actualPage.goto(`${fixture.url}advanced?next=1`);
    await assert.rejects(
      controller.execute("browser_act", { pageId, observationId: resized.observationId, action: click }),
      error("stale_observation")
    );
  }
);

test(
  "navigation during screenshot feedback cannot bind old pixels to the new page",
  browserTestOptions,
  async (t) => {
    for (const operation of ["browser_observe", "browser_act"]) {
      await t.test(operation, async (t) => {
        const { controller, pageId, fixture } = await setup(t);
        const actualPage = controller.context.pages()[0];
        let captured, release;
        const screenshotCaptured = new Promise((resolve) => {
          captured = resolve;
        });
        const registration = new Promise((resolve) => {
          release = resolve;
        });
        controller.registrations.add(registration);
        const screenshot = actualPage.screenshot.bind(actualPage);
        actualPage.screenshot = async (...args) => {
          const pixels = await screenshot(...args);
          captured();
          return pixels;
        };
        t.after(() => {
          release();
          controller.registrations.delete(registration);
          actualPage.screenshot = screenshot;
        });
        const pending = controller.execute(operation, {
          pageId,
          observation: "screenshot",
          ...(operation === "browser_act"
            ? { action: { type: "click", target: { ...role("Save"), nth: 0 } } }
            : {})
        });
        const outcome = pending.then(
          (result) => ({ result }),
          (failure) => ({ failure })
        );
        await screenshotCaptured;
        // Real pixels from A have completed. Keep the registration await pending until real navigation B completes.
        await actualPage.goto(`${fixture.url}advanced?during-capture=${operation}`);
        release();
        const { result, failure } = await outcome;
        if (operation === "browser_observe") {
          assert.equal(failure?.errorCode, "observation_changed");
          assert.equal(failure.requiresObservation, true);
        } else {
          assert.equal(result.observationStatus, "failed");
          assert.equal(result.observationError, "observation_changed");
          assert.equal(result.dispatchStatus, "sent");
          assert.equal(result.requiresObservation, true);
        }
        assert.equal(controller.observations.has(pageId), false);
        await assert.rejects(
          controller.execute("browser_act", {
            pageId,
            observation: "none",
            action: { type: "click", target: { ...role("Save"), nth: 0 } }
          }),
          error("observation_required")
        );
        const fresh = await controller.execute("browser_observe", { pageId, observation: "screenshot" });
        assert.ok(fresh.observationId);
        assert.equal(fresh.requiresObservation, false);
      });
    }
  }
);

test(
  "failed explicit capture gates the backend even when the preceding action omitted feedback",
  browserTestOptions,
  async (t) => {
    const { controller, fixture } = await setup(t);
    const { pageId } = await controller.execute("browser_open", { url: fixture.url });
    // Invalid frame selection fails before capture and must not gate an otherwise usable page.
    await assert.rejects(
      controller.execute("browser_observe", { pageId, frameId: "frame_missing", observation: "aria" }),
      error("frame_not_found")
    );
    const cheap = await controller.execute("browser_act", {
      pageId,
      observation: "none",
      action: { type: "click", target: role("Remove body") }
    });
    assert.equal(cheap.dispatchStatus, "sent");
    assert.equal(cheap.requiresObservation, false);
    await assert.rejects(
      controller.execute("browser_observe", { pageId, observation: "aria", timeoutMs: 100 }),
      (failure) => {
        assert.equal(failure.errorCode, "browser_failed");
        assert.equal(failure.dispatchStatus, "not_sent");
        assert.equal(failure.requiresObservation, true);
        return true;
      }
    );
    const metadata = await controller.execute("browser_observe", { pageId, observation: "none" });
    assert.equal(metadata.requiresObservation, true);
    // This invokes the shared backend directly, without any SDK object or VM-local state.
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        observation: "none",
        action: { type: "navigate", url: fixture.url }
      }),
      error("observation_required")
    );
    const recovered = await controller.execute("browser_observe", { pageId, observation: "screenshot" });
    assert.equal(recovered.requiresObservation, false);
    assert.ok(recovered.observationId);
    const navigated = await controller.execute("browser_act", {
      pageId,
      observation: "none",
      action: { type: "navigate", url: fixture.url }
    });
    assert.equal(navigated.dispatchStatus, "sent");
  }
);

test(
  "sent errors and failed feedback gate backend actions until an actual observation succeeds",
  browserTestOptions,
  async (t) => {
    const { controller, fixture } = await setup(t);
    const { pageId } = await controller.execute("browser_open", { url: fixture.url });
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        action: { type: "click", target: role("Save"), expectDownload: true },
        timeoutMs: 2000
      }),
      (value) => value.dispatchStatus === "sent"
    );
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        observation: "none",
        action: { type: "click", target: role("Save") }
      }),
      error("observation_required")
    );
    await controller.execute("browser_observe", { pageId, observation: "none" });
    await assert.rejects(
      controller.execute("browser_act", { pageId, action: { type: "click", target: role("Save") } }),
      error("observation_required")
    );
    await controller.execute("browser_observe", { pageId, observation: "aria" });
    const failure = await controller.execute("browser_act", {
      pageId,
      action: { type: "click", target: role("Remove body") },
      timeoutMs: 5000
    });
    assert.equal(failure.observationStatus, "failed");
    await assert.rejects(
      controller.execute("browser_act", {
        pageId,
        observation: "none",
        action: { type: "navigate", url: fixture.url }
      }),
      error("observation_required")
    );
    // A screenshot remains possible without body/ARIA; that real observation recovers the page.
    await controller.execute("browser_observe", { pageId, observation: "screenshot" });
    assert.equal(
      (
        await controller.execute("browser_act", {
          pageId,
          observation: "none",
          action: { type: "navigate", url: fixture.url }
        })
      ).dispatchStatus,
      "sent"
    );
  }
);

test(
  "semantic actions wait within a stable scope for one target without replaying input",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    const click = (target, timeoutMs = 2000) =>
      controller.execute("browser_act", {
        pageId,
        timeoutMs,
        observation: "aria",
        action: { type: "click", target }
      });
    const target = { ...role("Commit entry"), scope: [role("Dynamic", "region")] };
    await assert.rejects(click(target, 80), error("target_not_found"));
    await click(role("Load entry"));
    const saved = await click(target);
    assert.match(saved.observation.ariaSnapshot, /Commits 1/);
    // The opener and save must each be seen once, even by an early capture listener.
    assert.match(saved.observation.ariaSnapshot, /Window clicks 2/);
    assert.equal(saved.dispatchStatus, "sent");
  }
);
for (const name of ["Recycle entry", "Go away"])
  test("waiting stops when the target changes: " + name, browserTestOptions, async (t) => {
    const { controller, pageId } = await setup(t);
    const click = (target) =>
      controller.execute("browser_act", {
        pageId,
        timeoutMs: 2000,
        observation: "none",
        action: { type: "click", target }
      });
    await click(role(name));
    await assert.rejects(
      click({ ...role("Commit entry"), scope: [role("Dynamic", "region")] }),
      error("target_changed")
    );
    const after = await controller.execute("browser_observe", { pageId, observation: "aria" });
    assert.doesNotMatch(after.ariaSnapshot, /Commits 1/);
  });

test(
  "semantic fill waits for a disabled field to become editable and fills once",
  browserTestOptions,
  async (t) => {
    const { controller, pageId } = await setup(t);
    await controller.execute("browser_act", {
      pageId,
      observation: "none",
      action: { type: "click", target: role("Unlock notes") }
    });
    const r = await controller.execute("browser_act", {
      pageId,
      timeoutMs: 2000,
      observation: "aria",
      action: { type: "fill", target: role("Deferred notes", "textbox"), value: "ready" }
    });
    assert.equal(r.dispatchStatus, "sent");
    assert.match(r.observation.ariaSnapshot, /Edit 1/);
  }
);
