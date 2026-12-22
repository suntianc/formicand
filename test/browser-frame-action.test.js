import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFixture, browserTestOptions } from "./browser-fixture.mjs";
import { registerIsolatedBrowser } from "../dist/src/kit/browser/browser-tools.js";
import { createVisualFeedback } from "../dist/src/kit/visual-feedback.js";
import { CuaScriptController } from "../dist/src/tools/cua-script.js";

const button = (name, frameId) => ({
  type: "click",
  target: { kind: "role", role: "button", name, ...(frameId && { frameId }) }
});
async function setup(t, visual) {
  const directory = await mkdtemp(join(tmpdir(), "formicand-frame-"));
  const site = await browserFixture();
  const tools = new Map();
  const controller = registerIsolatedBrowser(
    { registerTool: (tool) => tools.set(tool.name, tool) },
    directory,
    true,
    visual
  );
  const vm = new CuaScriptController();
  t.after(async () => {
    await vm.dispose();
    await controller.dispose();
    await site.close();
    await rm(directory, { recursive: true, force: true });
  });
  const invoke = (name, params, signal, id = "direct") =>
    tools.get(name).execute(id, params, signal, undefined, { model: { input: ["image", "text"] } });
  const run = (code) =>
    vm.execute({ code }, (name, params, signal) => invoke(name, params, signal, "cua-rpc-test"));
  const open = async () =>
    (await invoke("browser_open", { url: site.url, observation: "aria" })).details.pageId;
  const pageId = await open();
  const page = controller.pages.get(pageId);
  const saves = [];
  await page.route("http://frame.example.test/**", async (route) => {
    if (route.request().url().endsWith("/save")) {
      saves.push(route.request().method());
      return route.fulfill({ body: "ok" });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><button><span>Save</span></button>
      <script>
      window.hits=0;
      window.addEventListener("click",e=>{
        if(e.isTrusted){hits++;fetch("/save",{method:"POST"});}
        if(window.block) e.stopImmediatePropagation();
      },true);
      </script>`
    });
  });
  await page.setContent(`<style>iframe{width:340px;height:160px;display:block}</style>
     <button onclick="++window.inputs">Next</button>
     <iframe name="child" src="http://frame.example.test/edit"></iframe>
     <script>window.inputs=0;window.outerHits=0;addEventListener("click",e=>{if(e.isTrusted&&e.target.tagName==="IFRAME")outerHits++},true)</script>`);
  const child = page.frame("child");
  const observe = (observation = "aria", id = pageId) =>
    invoke("browser_observe", { pageId: id, observation });
  const view = (await observe()).details;
  const frameId = view.frames.find((frame) => frame.name === "child").frameId;
  const act = (action, observation = "none", extra = {}) =>
    invoke("browser_act", { pageId, action, observation, ...extra });
  const next = () => act(button("Next"));
  const blocked = async () => {
    const denied = await next();
    assert.equal(denied.isError, true);
    assert.equal(denied.details.errorCode, "observation_required");
    assert.equal(denied.details.dispatchStatus, "not_sent");
    assert.equal(denied.details.requiresObservation, true);
    assert.equal(denied.details.next, "observe");
  };
  return {
    controller,
    page,
    child,
    pageId,
    frameId,
    main: view.frameId,
    open,
    act,
    next,
    blocked,
    observe,
    invoke,
    run,
    saves,
    save: button("Save", frameId)
  };
}

test(
  "a nested semantic click checks the original node independently of the feedback frame",
  browserTestOptions,
  async (t) => {
    const { page, child, act, main, save, next, saves } = await setup(t);
    const { details } = await act(save, "aria", { frameId: main });
    assert.equal(details.dispatchStatus, "sent");
    assert.equal(details.targetCheck?.status, "confirmed");
    assert.equal(details.requiresObservation, false);
    assert.equal(details.next, "continue");
    assert.deepEqual(details.check, { kind: "none", status: "not_requested" });
    assert.equal(details.observation.frameId, main);
    assert.equal(await child.evaluate(() => window.hits), 1);
    assert.deepEqual(saves, ["POST"]);
    assert.equal((await next()).details.dispatchStatus, "sent");
    assert.equal(await page.evaluate(() => window.inputs), 1);
  }
);

test(
  "an uncertain nested click gates every entry point until a later explicit observation of this page",
  { ...browserTestOptions, timeout: 60000 },
  async (t) => {
    const { page, child, pageId, open, act, save, invoke, observe, run, blocked, next } = await setup(t);
    const other = await open();
    await child.evaluate(() => {
      window.block = true;
    });
    const bind = "cua.browser.use(" + JSON.stringify(pageId) + ")";
    let clicks = 0;
    for (const entry of ["direct", "QuickJS"])
      for (const mode of ["aria", "screenshot", "both", "none"]) {
        await t.test(entry + " " + mode, async () => {
          const result =
            entry === "direct"
              ? await act(save, mode)
              : await run(
                  "const t=" +
                    bind +
                    ";await t.act(" +
                    JSON.stringify(save) +
                    "," +
                    JSON.stringify({ observation: mode }) +
                    ");await t.getByText('Next').click()"
                );
          clicks++;
          const facts = result.details.calls?.[0] ?? result.details;
          assert.equal(facts.dispatchStatus, "sent");
          assert.equal(facts.targetCheck?.status, "unconfirmed");
          assert.equal(facts.requiresObservation, true);
          assert.equal(facts.next, "observe");
          assert.equal(result.details.observation?.observationId, undefined);
          if (entry === "QuickJS") {
            assert.equal(result.details.errorCode, "observation_required");
            assert.equal(result.details.targetCheck.status, "unconfirmed");
          }
          await blocked();
          await observe("aria", other);
          assert.equal((await observe("none")).details.requiresObservation, true);
          const wait = await invoke("browser_wait", {
            pageId,
            condition: { type: "element", target: button("Next").target, state: "visible" },
            observation: "both"
          });
          assert.equal(wait.details.status, "condition_met");
          assert.equal(wait.details.requiresObservation, true);
          assert.equal(wait.details.observation.observationId, undefined);
          assert.equal(wait.details.next, "observe");
          await blocked();
          const denied = await run("await " + bind + ".getByText('Next').click()");
          assert.equal(denied.details.errorCode, "observation_required");
          assert.equal(denied.details.dispatchStatus, "not_sent");
          assert.equal(await page.evaluate(() => window.inputs), clicks - 1);
          assert.equal(await child.evaluate(() => window.hits), clicks);
          if (entry === "direct")
            assert.equal(
              (await run("return (await " + bind + ".observe({observation:'aria'})).requiresObservation"))
                .details.value,
              false
            );
          else assert.equal((await observe("screenshot")).details.requiresObservation, false);
          assert.equal((await next()).details.dispatchStatus, "sent");
        });
      }
  }
);

test(
  "a failed or outdated screenshot delivery cannot release a queued input",
  browserTestOptions,
  async (t) => {
    const entered = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const deliver = createVisualFeedback();
    let replace = false;
    const { child, act, save, observe, next, blocked, page } = await setup(t, async (...args) => {
      if (replace) {
        await child.goto("http://frame.example.test/replaced");
        return deliver(...args);
      }
      entered.resolve();
      await finish.promise;
      throw Error("feedback interrupted");
    });
    await child.evaluate(() => {
      window.block = true;
    });
    assert.equal((await act(save)).details.requiresObservation, true);
    const read = observe("screenshot");
    await entered.promise;
    const queued = next();
    finish.resolve();
    const failed = await read;
    assert.equal(failed.isError, true);
    assert.equal(failed.details.requiresObservation, true);
    assert.equal((await queued).details.errorCode, "observation_required");
    assert.equal(await page.evaluate(() => window.inputs), 0);
    replace = true;
    const stale = await observe("screenshot");
    assert.equal(stale.details.errorCode, "observation_changed");
    await blocked();
    await observe();
    assert.equal((await next()).details.dispatchStatus, "sent");
  }
);

test(
  "cancellation while returning frame feedback keeps other tabs and the dispatched receipt",
  browserTestOptions,
  async (t) => {
    const cancel = new AbortController();
    const { open, pageId, save, invoke, observe, blocked, saves } = await setup(t, async () => {
      cancel.abort();
      cancel.signal.throwIfAborted();
    });
    const other = await open();
    const result = await invoke(
      "browser_act",
      { pageId, action: save, observation: "screenshot" },
      cancel.signal
    );
    assert.equal(result.details.errorCode, "feedback_cancelled");
    assert.equal(result.details.dispatchStatus, "sent");
    assert.equal(result.details.targetCheck?.status, "confirmed");
    assert.equal(result.details.requiresObservation, true);
    assert.equal((await observe("aria", other)).details.pageId, other);
    await blocked();
    assert.deepEqual(saves, ["POST"]);
  }
);

test("already queued observations cannot acknowledge an unfinished input", browserTestOptions, async (t) => {
  const { child, act, save, observe, blocked, next } = await setup(t);
  await child.evaluate(() => {
    window.block = true;
  });
  const [click, early] = await Promise.all([act(save, "both"), observe("screenshot")]);
  assert.equal(click.details.targetCheck?.status, "unconfirmed");
  assert.equal(early.details.requiresObservation, true);
  assert.equal(early.details.observationId, undefined);
  await blocked();
  assert.equal((await observe()).details.requiresObservation, false);
  assert.equal((await next()).details.dispatchStatus, "sent");
});

test(
  "a real trusted hit on an ancestor frame is a mismatch, with no second dispatch",
  browserTestOptions,
  async (t) => {
    const { controller, page, child, act, save, blocked, saves } = await setup(t);
    // Controlled interference at the final Playwright boundary only. Move
    // the frame border across the prepared point and send exactly one input.
    const locate = controller.actionTarget.bind(controller);
    controller.actionTarget = async (...args) => {
      const binding = await locate(...args);
      if (binding.frame === child)
        binding.target.click = async () => {
          const box = await binding.target.boundingBox();
          await page.locator("iframe").evaluate((f) => {
            f.style.borderTop = "100px solid black";
            return new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            );
          });
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        };
      return binding;
    };
    const { details } = await act(save, "both");
    assert.equal(await page.evaluate(() => window.outerHits), 1);
    assert.equal(await child.evaluate(() => window.hits), 0);
    assert.deepEqual(saves, []);
    assert.equal(details.dispatchStatus, "sent");
    assert.equal(details.targetCheck?.status, "mismatch");
    assert.equal(details.next, "observe");
    await blocked();
  }
);

test(
  "Promise.all in the guest cannot acknowledge the pending click, and a navigation needs a fresh read",
  browserTestOptions,
  async (t) => {
    const { pageId, page, run, child, save, blocked, act, observe } = await setup(t);
    await child.evaluate(() => {
      window.block = true;
    });
    const result = await run(
      "const t=cua.browser.use(" +
        JSON.stringify(pageId) +
        ");return await Promise.all([t.act(" +
        JSON.stringify(save) +
        ").catch(e=>e.targetCheck.status),t.observe().then(r=>r.requiresObservation).catch(e=>e.errorCode)])"
    );
    assert.deepEqual(result.details.value, ["unconfirmed", "observation_required"]);
    await blocked();
    await page.reload();
    await blocked();
    assert.equal((await observe()).details.requiresObservation, false);
    assert.equal((await act(button("Save"))).details.dispatchStatus, "sent");
  }
);

test(
  "preparation refuses known obstruction and a spent deadline, without sacrificing another page",
  browserTestOptions,
  async (t) => {
    const { controller, page, pageId, child, act, open, observe, save, invoke } = await setup(t);
    const other = await open();
    await page.evaluate(() => {
      const blocker = document.createElement("div");
      blocker.id = "overlay";
      blocker.style = "position:fixed;inset:0;z-index:10;background:gray";
      document.body.append(blocker);
    });
    const blocked = await act(save);
    assert.equal(blocked.details.errorCode, "target_unstable");
    assert.equal(blocked.details.dispatchStatus, "not_sent");
    assert.equal(blocked.details.targetCheck, undefined);
    await page.locator("#overlay").evaluate((node) => node.remove());
    const timeout = await act(save, "none", { timeoutMs: 40 });
    assert.equal(timeout.details.errorCode, "target_unstable");
    assert.equal(timeout.details.dispatchStatus, "not_sent");
    await child.evaluate(() => {
      document.querySelector("button").disabled = true;
    });
    const cancel = new AbortController();
    const pending = invoke("browser_act", { pageId, action: save }, cancel.signal);
    setTimeout(() => cancel.abort(), 50);
    const abort = await pending;
    assert.equal(abort.details.errorCode, "cancelled");
    assert.equal(abort.details.dispatchStatus, "not_sent");
    await child.evaluate(() => {
      document.querySelector("button").disabled = false;
    });
    assert.equal((await observe("aria", other)).details.pageId, other);
    assert.equal(await child.evaluate(() => window.hits), 0);
    const recovered = await act(save);
    assert.equal(recovered.details.targetCheck?.status, "confirmed", JSON.stringify(recovered.details));
    assert.equal(await child.evaluate(() => window.hits), 1);
  }
);

test(
  "a nested click waits for the actual last wheel, including inside a scroller and at its edge",
  browserTestOptions,
  async (t) => {
    const { controller, page, child, act, save, observe } = await setup(t);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML(
        "beforeend",
        '<div id="panel" style="position:absolute;top:230px;height:140px;overflow:auto;width:280px"><div style="height:800px">List</div></div>'
      );
      window.order = [];
      const panel = document.querySelector("#panel");
      for (const name of ["wheel", "scroll", "scrollend"])
        panel.addEventListener(name, () => window.order.push(name));
    });
    const wheel = async (deltaY) => {
      const shot = await observe("screenshot");
      const moved = await act({ type: "scroll", x: 45, y: 270, deltaX: 0, deltaY }, "none", {
        observationId: shot.details.observationId
      });
      assert.equal(moved.details.dispatchStatus, "sent");
    };
    const click = async () => {
      const result = await act(save, "none", { timeoutMs: 2600 });
      assert.equal(result.details.targetCheck?.status, "confirmed", JSON.stringify(result.details));
    };
    await wheel(100);
    await wheel(150);
    await click();
    const events = await page.evaluate(() => window.order);
    assert.ok(events.lastIndexOf("scrollend") > events.lastIndexOf("wheel"), JSON.stringify(events));
    await page.locator("#panel").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await wheel(180);
    await click();
    assert.equal(await child.evaluate(() => window.hits), 2);
  }
);

test(
  "wheels in a child document and an open shadow tree finish on their own containers",
  browserTestOptions,
  async (t) => {
    const { page, child, act, observe, save } = await setup(t);
    await child.evaluate(() => {
      document.body.style.height = "1200px";
      window.ends = 0;
      addEventListener("scrollend", () => window.ends++, true);
    });
    await page.evaluate(() => {
      const panel = document.createElement("div");
      panel.style.cssText = "position:absolute;top:260px;left:10px;width:320px";
      document.body.append(panel);
      const root = panel.attachShadow({ mode: "open" });
      root.innerHTML = '<div style="overflow:auto;height:120px"><div style="height:900px">Items</div></div>';
      window.ends = 0;
      root.addEventListener("scrollend", () => window.ends++, true);
    });
    for (const [owner, y] of [
      [child, 103],
      [page, 300]
    ]) {
      const shot = await observe("screenshot");
      const scroll = await act({ type: "scroll", x: 95, y, deltaX: 0, deltaY: 90 }, "none", {
        observationId: shot.details.observationId
      });
      assert.equal(scroll.details.dispatchStatus, "sent");
      const click = await act(save, "none", { timeoutMs: 2600 });
      assert.equal(click.details.targetCheck?.status, "confirmed", JSON.stringify(click.details));
      assert.ok(await owner.evaluate(() => window.ends > 0));
    }
    assert.equal(await child.evaluate(() => window.hits), 2);
  }
);

test(
  "in-flight timeout cancels the click before an obstruction is lifted, with no late input",
  browserTestOptions,
  async (t) => {
    const { controller, page, child, pageId, open, act, save, observe, blocked } = await setup(t);
    const other = await open();
    const locate = controller.actionTarget.bind(controller);
    let calls = 0;
    controller.actionTarget = async (...args) => {
      const binding = await locate(...args);
      if (binding.frame === child) {
        const click = binding.target.click.bind(binding.target);
        binding.target.click = async (options) => {
          calls++;
          await page.locator("iframe").evaluate((f) => {
            f.style.pointerEvents = "none";
          });
          return click(options);
        };
      }
      return binding;
    };
    const result = await act(save, "none", { timeoutMs: 3000 });
    assert.equal(result.details.dispatchStatus, "unknown");
    assert.equal(result.details.targetCheck?.status, "unconfirmed");
    assert.equal(calls, 1);
    await blocked();
    await page.locator("iframe").evaluate((f) => {
      f.style.pointerEvents = "auto";
    });
    assert.equal((await observe("aria", other)).details.pageId, other);
    await page.waitForTimeout(550);
    assert.equal(await child.evaluate(() => window.hits), 0);
    assert.equal(await page.evaluate(() => window.inputs), 0);
    assert.equal((await observe("aria", pageId)).details.requiresObservation, false);
  }
);

test(
  "missing scrollend on the actual container is not replaced by another scroller's event",
  browserTestOptions,
  async (t) => {
    const { controller, page, act, save, observe, child } = await setup(t);
    await page.evaluate(() => {
      document.body.style.height = "2500px";
      document.body.insertAdjacentHTML(
        "beforeend",
        '<div style="height:100px;overflow:auto" id="other"><div style="height:550px"></div></div>'
      );
      window.addEventListener(
        "scrollend",
        (event) => {
          if (event.target === document) event.stopImmediatePropagation();
        },
        true
      );
    });
    const shot = await observe("screenshot");
    await act({ type: "scroll", x: 540, y: 350, deltaX: 0, deltaY: 90 }, "none", {
      observationId: shot.details.observationId
    });
    await page.waitForFunction(() => scrollY > 0);
    await page.evaluate(() => {
      document.querySelector("#other").scrollTop = 50;
    });
    const refused = await act(save, "none", { timeoutMs: 1200 });
    assert.equal(refused.details.errorCode, "target_unstable");
    assert.equal(refused.details.dispatchStatus, "not_sent");
    assert.equal(await child.evaluate(() => window.hits), 0);
  }
);

test(
  "newly visible nested frames are prepared outside-in, and synthetic clicks do not supply the receipt",
  browserTestOptions,
  async (t) => {
    const { controller, page, act, observe } = await setup(t);
    await page.setContent(
      `<div style="height:1600px"></div><iframe name="outer" style="border:3px solid; width:400px; height:220px" srcdoc="<div style='height:520px'></div><iframe width='300' height='100' name='inside' src='http://frame.example.test/edit'></iframe>"></iframe>`
    );
    const view = await observe();
    const frameId = view.details.frames.find((f) => f.name === "inside").frameId;
    const inner = page.frame("inside");
    await inner.evaluate(() => {
      window.addEventListener("pointerdown", () => document.querySelector("button").click(), true);
    });
    const result = await act(button("Save", frameId), "aria", { timeoutMs: 3000 });
    assert.equal(result.details.targetCheck?.status, "confirmed", JSON.stringify(result.details));
    assert.equal(result.details.requiresObservation, false);
    assert.equal(await inner.evaluate(() => window.hits), 1);
  }
);

test(
  "conflicting trusted inputs and a same-action navigation cannot silently release the gate",
  browserTestOptions,
  async (t) => {
    const { controller, page, child, act, save, observe, blocked } = await setup(t);
    const locate = controller.actionTarget.bind(controller);
    controller.actionTarget = async (...args) => {
      const binding = await locate(...args);
      if (binding.frame === child) {
        const click = binding.target.click.bind(binding.target);
        binding.target.click = async (options) => {
          await page.mouse.click(400, 500);
          return click(options);
        };
      }
      return binding;
    };
    const conflict = await act(save);
    assert.equal(conflict.details.targetCheck.status, "unconfirmed");
    await blocked();
    controller.actionTarget = locate;
    await observe();
    await child.evaluate(() => {
      window.addEventListener(
        "click",
        () => {
          location.replace("/replaced");
        },
        true
      );
    });
    const navigation = await act(save, "both");
    await child.waitForURL("**/replaced");
    assert.equal(navigation.details.dispatchStatus, "sent");
    assert.ok(["confirmed", "unconfirmed"].includes(navigation.details.targetCheck.status));
    assert.equal(navigation.details.requiresObservation, true);
    await blocked();
  }
);

test(
  "small, large and zoomed frames remain actionable during subpixel drift",
  browserTestOptions,
  async (t) => {
    const { page, child, save, act, observe } = await setup(t);
    for (const [width, height, zoom] of [
      [140, 64, 1],
      [370, 127, 1.25],
      [720, 480, 0.8]
    ]) {
      await page.locator("iframe").evaluate(
        (frame, { width, height, zoom }) => {
          frame.style.width = width + "px";
          frame.style.height = height + "px";
          frame.style.zoom = String(zoom);
          frame.animate([{ transform: "translateY(0)" }, { transform: "translateY(.3px)" }], {
            duration: 150,
            fill: "forwards"
          });
        },
        { width, height, zoom }
      );
      const result = await act(save, "aria");
      assert.equal(result.details.targetCheck?.status, "confirmed", JSON.stringify(result.details));
      if (result.details.requiresObservation) await observe();
    }
    assert.equal(await child.evaluate(() => window.hits), 3);
    assert.equal(await page.evaluate(() => window.outerHits), 0);
  }
);

test(
  "a frame that leaves the viewport and returns during dispatch is never considered stationary",
  browserTestOptions,
  async (t) => {
    const { controller, page, save, act, child, blocked } = await setup(t);
    const locate = controller.actionTarget.bind(controller);
    controller.actionTarget = async (...args) => {
      const current = await locate(...args);
      const click = current.target.click.bind(current.target);
      current.target.click = async (options) => {
        await page.locator("iframe").evaluate(async (frame) => {
          const tick = () => new Promise((resolve) => requestAnimationFrame(resolve));
          frame.style.transform = "translateY(1400px)";
          await tick();
          await tick();
          frame.style.transform = "";
          await tick();
          await tick();
        });
        await click(options);
      };
      return current;
    };
    const result = await act(save, "both");
    assert.equal(result.details.dispatchStatus, "sent");
    assert.equal(result.details.requiresObservation, true);
    assert.equal(result.details.targetCheck?.moved, true);
    assert.equal(await child.evaluate(() => window.hits), 1);
    await blocked();
  }
);

test(
  "a document replacement during feedback cannot authorize more input or revive a screenshot",
  browserTestOptions,
  async (t) => {
    const { page, child, pageId, save, act, observe, blocked, invoke, open } = await setup(t);
    await child.evaluate(() => {
      window.block = true;
    });
    await act(save);
    await blocked();
    const capture = page.screenshot.bind(page);
    page.screenshot = async (options) => {
      const image = await capture(options);
      await child.goto("http://frame.example.test/replaced");
      return image;
    };
    const read = await observe("screenshot");
    assert.equal(read.details.errorCode, "observation_changed");
    assert.equal(read.details.requiresObservation, true);
    assert.equal(read.details.observationId, undefined);
    await blocked();
    await invoke("browser_close", { pageId });
    const replacement = await open();
    assert.notEqual(replacement, pageId);
    assert.equal((await observe("aria", replacement)).details.requiresObservation, false);
    assert.equal((await observe()).details.errorCode, "page_not_found");
  }
);

test(
  "other frame inputs keep their own checkbox, double-click and download evidence",
  browserTestOptions,
  async (t) => {
    const { child, frameId, act, save, observe, page } = await setup(t);
    await child.setContent(
      '<button>Save</button><input type=checkbox checked aria-label="Flag"><input aria-label="Note"><select aria-label="Color"><option>A</option><option>B</option></select><a href="data:text/plain,ok" download="proof.txt">Download</a>'
    );
    await child.evaluate(() => {
      window.events = [];
      for (const name of ["dblclick", "change", "keydown"])
        addEventListener(name, (e) => window.events.push(e.type));
    });
    const check = {
      type: "click",
      target: { kind: "role", role: "checkbox", name: "Flag", frameId },
      desiredChecked: true
    };
    const current = await act(check);
    assert.equal(current.details.dispatchStatus, "not_sent");
    assert.equal(current.details.checked, true);
    const changed = await act({ ...check, desiredChecked: false });
    assert.equal(changed.details.checked, false);
    assert.equal(changed.details.check.status, "condition_met");
    const doubled = await act({ ...save, double: true });
    assert.equal(doubled.details.dispatchStatus, "sent");
    assert.equal(doubled.details.targetCheck, undefined);
    const target = { kind: "label", text: "Note", frameId };
    for (const action of [
      { type: "fill", target, value: "hello" },
      { type: "press", target, key: "Tab" },
      { type: "select", target: { ...target, text: "Color" }, value: "B" }
    ])
      assert.equal((await act(action)).details.dispatchStatus, "sent");
    assert.equal(await child.getByLabel("Note").inputValue(), "hello");
    assert.equal(await child.getByLabel("Color").inputValue(), "B");
    const events = await child.evaluate(() => window.events);
    assert.equal(events.filter((event) => event === "dblclick").length, 1);
    assert.ok(events.includes("keydown"));
    const file = await act(
      {
        type: "click",
        target: { kind: "role", role: "link", name: "Download", frameId },
        expectDownload: true
      },
      "aria",
      { timeoutMs: 3000 }
    );
    assert.equal(file.details.check?.kind, "download", JSON.stringify(file.details));
    assert.equal(file.details.targetCheck, undefined);
    const shot = await observe("screenshot");
    const point = { type: "click_at", x: 12, y: 12 };
    const raw = await act(point, "none", { observationId: shot.details.observationId });
    assert.equal(raw.details.dispatchStatus, "sent");
    assert.equal(raw.details.targetCheck, undefined);
    assert.equal(
      (await act(point, "none", { observationId: shot.details.observationId })).details.dispatchStatus,
      "not_sent"
    );
    assert.equal(await page.evaluate(() => window.inputs), 1);
  }
);
