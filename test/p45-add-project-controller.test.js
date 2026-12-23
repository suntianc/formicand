import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { createAddProjectController } from "../web/assets/controllers/add-project.js";

function fixture(t, { api, command } = {}) {
  const { window, document } = parseHTML(readFileSync("web/index.html", "utf8"));
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    formicandDesktop: globalThis.formicandDesktop,
    CSS: globalThis.CSS
  };
  globalThis.window = window;
  globalThis.document = document;
  globalThis.CSS = { escape: (value) => value };
  window.HTMLElement.prototype.getClientRects ??= () => [];
  const calls = [];
  const created = [];
  const listed = [];
  const toasts = [];
  const started = [];
  const controller = createAddProjectController({
    api: async (path, options) => {
      calls.push({ path, options });
      return api(path, options);
    },
    command: async (path, options) => {
      calls.push({ path, options });
      return command(path, options);
    },
    showToast: (message) => toasts.push(message),
    onCreated: (project) => {
      created.push(project);
    },
    onListed: (project) => listed.push(project),
    onCloneStarted: (clone) => started.push(clone)
  });
  const $ = (selector) => document.querySelector(selector);
  const submit = () =>
    $(".add-project-dialog form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  t.after(() => {
    controller.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { controller, calls, created, listed, started, toasts, $, submit, window };
}

test("adding a local project sends the folder, closes and hands the project over", async (t) => {
  const f = fixture(t, {
    command: async () => ({ project: { projectId: "project_new", projectName: "新项目" } })
  });
  f.controller.open();
  assert.equal(f.$("#add-project-modal").hidden, false);
  assert.equal(f.$("#add-project-tab-local").getAttribute("aria-selected"), "true");
  f.$("#add-project-name").value = "新项目";
  f.$("#add-project-directory").value = "/tmp/new";
  f.submit();
  await delay(0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/api/projects");
  assert.deepEqual(f.calls[0].options.body, { projectName: "新项目", projectDirectory: "/tmp/new" });
  assert.deepEqual(f.created, [{ projectId: "project_new", projectName: "新项目" }]);
  assert.equal(f.$("#add-project-modal").hidden, true);
  assert.equal(f.$("#add-project-name").value, "");
});

test("the project name follows folder changes until the user enters a name", async (t) => {
  const f = fixture(t);
  f.controller.open();
  const name = f.$("#add-project-name");
  const directory = f.$("#add-project-directory");
  const fill = (input, value) => {
    input.value = value;
    input.dispatchEvent(new f.window.Event("input"));
  };
  f.window.formicandDesktop = { chooseProject: async () => "/tmp/我的项目/" };
  f.$("#add-project-directory-choose").click();
  await delay(0);
  assert.equal(name.value, "我的项目");
  fill(directory, "C:\\work\\my site.git\\");
  assert.equal(name.value, "my site.git");
  fill(directory, "/tmp/site/src/../.");
  assert.equal(name.value, "site");
  fill(name, "自定义名称");
  fill(directory, "/tmp/second");
  assert.equal(name.value, "自定义名称");
  fill(name, "");
  fill(directory, "/tmp/third");
  assert.equal(name.value, "third");
});

test("a folder is required and adding a filesystem root needs an explicit name", (t) => {
  const f = fixture(t);
  f.controller.open();
  f.submit();
  assert.equal(f.$("#add-project-state").textContent, "请选择工作文件夹");
  for (const root of ["/", "C:\\"]) {
    f.$("#add-project-directory").value = root;
    f.submit();
    assert.equal(f.$("#add-project-state").textContent, "请填写项目名称");
  }
  assert.equal(f.calls.length, 0);
});

test("a late answer for a dialog closed meanwhile leaves the reopened one alone", async (t) => {
  let answer;
  const f = fixture(t, {
    command: () =>
      new Promise((resolve) => {
        answer = resolve;
      })
  });
  f.controller.open();
  f.$("#add-project-name").value = "项目 A";
  f.$("#add-project-directory").value = "/tmp/a";
  f.submit();
  await delay(0);
  f.controller.close();
  f.controller.open();
  f.$("#add-project-name").value = "项目 B";
  answer({ project: { projectId: "project_a", projectName: "项目 A" } });
  await delay(0);
  assert.deepEqual(f.created, [], "no switch to A");
  assert.deepEqual(f.listed, [{ projectId: "project_a", projectName: "项目 A" }], "A still joins the list");
  assert.equal(f.$("#add-project-modal").hidden, false);
  assert.equal(f.$("#add-project-name").value, "项目 B");
});

test("a failed local attempt keeps the dialog and its inputs", async (t) => {
  const f = fixture(t, {
    command: async () => {
      throw new Error("该工作文件夹已属于另一个项目");
    }
  });
  f.controller.open();
  f.$("#add-project-name").value = "重复项目";
  f.$("#add-project-directory").value = "/tmp/taken";
  f.submit();
  await delay(0);
  assert.equal(f.$("#add-project-modal").hidden, false);
  assert.match(f.$("#add-project-state").textContent, /另一个项目/);
  assert.equal(f.$("#add-project-state").getAttribute("role"), "alert");
  assert.equal(f.$("#add-project-name").value, "重复项目");
  assert.equal(f.$("#add-project-directory").value, "/tmp/taken");
  assert.deepEqual(f.created, []);
});

test("the Git panel starts a clone, closes and hands it to the project list", async (t) => {
  const f = fixture(t, {
    api: async () => ({ clone: { cloneId: "clone_1", state: "cloning", progress: 0, name: "website" } })
  });
  f.controller.open();
  f.$("#add-project-tab-git").click();
  assert.equal(f.$("#add-project-panel-local").hidden, true);
  assert.equal(f.$("#add-project-panel-git").hidden, false);
  assert.equal(f.$("#add-project-submit").textContent, "克隆并添加");
  f.$("#add-project-remote").value = "git@github.com:acme/website.git";
  f.$("#add-project-destination").value = "/tmp/website";
  f.$("#add-project-branch").value = "release";
  f.submit();
  await delay(0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/api/project-clones");
  assert.equal(f.calls[0].options.json.remoteUrl, "git@github.com:acme/website.git");
  assert.equal(f.calls[0].options.json.destination, "/tmp/website");
  assert.equal(f.calls[0].options.json.branch, "release");
  assert.match(f.calls[0].options.json.operationId, /^clone:/);
  assert.equal(f.$("#add-project-modal").hidden, true);
  assert.deepEqual(
    f.started.map((clone) => clone.cloneId),
    ["clone_1"]
  );
});

test("a clone refused at the start keeps the dialog and its inputs", async (t) => {
  const f = fixture(t, {
    api: async () => {
      throw new Error("目标文件夹已存在，请选择其他位置");
    }
  });
  f.controller.open();
  f.$("#add-project-tab-git").click();
  f.$("#add-project-remote").value = "https://example.test/acme/site.git";
  f.$("#add-project-destination").value = "/tmp/site";
  f.submit();
  await delay(0);
  assert.equal(f.$("#add-project-modal").hidden, false);
  assert.match(f.$("#add-project-state").textContent, /目标文件夹已存在/);
  assert.equal(f.$("#add-project-remote").value, "https://example.test/acme/site.git");
  assert.deepEqual(f.started, []);
});
