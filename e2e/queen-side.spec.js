import { join } from "node:path";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { fixtureFetch } from "../test/fixtures/backend-credentials.mjs";
import { AGENT_FEATURES } from "../dist/src/kit/link/api.js";
import { HERE, HOME, OFFICE, pairComputers } from "./computers-fixture.js";
import { createProject, createTask } from "./p45-work-helpers.js";

const MINUTE = 60_000;
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();

const job = (id, more) => ({
  id,
  computer: OFFICE,
  computerName: "公司电脑",
  project: "p",
  projectName: "website",
  title: id,
  createdAt: ago(30),
  updatedAt: ago(5),
  state: "working",
  since: ago(18),
  steps: [
    { at: ago(30), what: "sent" },
    { at: ago(18), what: "working" }
  ],
  ...more
});
const asking = (id, taskId, more) =>
  job(id, {
    title: "修复重复扣款",
    taskId,
    state: "asking",
    since: ago(28),
    questions: [
      {
        id: "q",
        askedAt: ago(5),
        ownerOnly: true,
        parts: [{ question: "要读支付测试密钥", context: "用来跑支付回归" }]
      }
    ],
    steps: [
      { at: ago(30), what: "sent" },
      { at: ago(28), what: "working" },
      { at: ago(5), what: "asking", text: "要读支付测试密钥" }
    ],
    ...more
  });

/** One turn of Queen's that sent these jobs out. */
function turn(ids, text) {
  const id = "11111111-1111-4111-8111-111111111111";
  let seq = 0;
  const kept = (event) => ({ ...event, id, seq: ++seq });
  const step = (record) => kept({ type: "activity", record: { occurredAt: ago(30), ...record } });
  return [
    kept({
      type: "message",
      source: { from: "device" },
      text: "修掉重复扣款，再查首页为什么慢",
      at: ago(31)
    }),
    ...ids.map((job) =>
      step({
        type: "tool_execution_end",
        toolCallId: job,
        toolName: "dispatch_job",
        result: { content: [{ type: "text", text: JSON.stringify({ id: job, computer: OFFICE }) }] },
        isError: false
      })
    ),
    step({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }
    }),
    kept({ type: "settled", at: ago(29) })
  ];
}

/** This computer and the office's, both real backends, and a Queen with work of hers on them. */
async function withQueen(page, options = {}) {
  const [here, office] = await Promise.all([
    startConfiguredDashboard({ defaultProject: false }),
    startConfiguredDashboard({ defaultProject: false })
  ]);
  for (const [dashboard, name, taskId, goal] of [
    [here, "notes", "here-one", "本机的会话"],
    [office, "website", "office-one", "修复重复扣款"]
  ]) {
    const { projectId } = await createProject(page, dashboard, name, join(dashboard.root, name));
    await createTask(page, dashboard, { taskId, goal, projectId });
  }
  const queen = await pairComputers(page, {
    others: [{ id: OFFICE, name: "公司电脑", dashboard: office, system: "windows" }],
    ...options
  });
  return {
    here,
    office,
    queen,
    async stop() {
      queen.close();
      await Promise.all([here.stop(), office.stop()]);
    }
  };
}

const openQueen = async (page) => {
  await page.locator("[data-pa-open]").click();
  await expect(page.locator("#personal-agent-pane")).toBeVisible();
};
const pane = (page) => page.locator("#queen-pane");
const group = (page, name) =>
  pane(page).locator(".queen-side-group", { has: page.getByRole("heading", { name, exact: true }) });

test("work Queen sent out is told under her reply and beside it, and leads to the session that waits", async ({
  page
}) => {
  const jobs = [
    asking("job-a", "office-one"),
    job("job-b", { title: "查首页加载变慢", taskId: "office-two" }),
    job("job-c", {
      title: "更新下载页",
      state: "queued",
      position: 1,
      steps: [{ at: ago(9), what: "sent" }]
    }),
    job("job-d", { title: "导出文件名被截断", state: "done", updatedAt: ago(60 * 24 * 40) })
  ];
  const side = await withQueen(page, {
    jobs,
    history: turn(["job-a", "job-b"], "两件都派给了公司电脑。"),
    replies: { "job-a": "回归要用到**支付测试密钥**，等你点一下。" }
  });
  try {
    await page.goto(side.here.base);
    await expect(page.locator("#personal-agent-sidebar .pa-badge")).toHaveText("1 等你处理");
    await openQueen(page);

    const card = page.locator("#personal-agent-conversation .queen-jobs");
    await expect(card.locator(".queen-job-row")).toHaveCount(2);
    await expect(card.locator(".queen-job-row").first()).toContainText("等你处理");
    await expect(card.locator(".queen-job-row").nth(1)).toContainText("进行中 · 18 分钟");
    await expect(pane(page).getByRole("tab", { name: "动态" })).toContainText("1");
    await expect(group(page, "等你处理")).toContainText("要读支付测试密钥");
    await expect(group(page, "进行中").locator(".queen-side-row")).toContainText(["18 分钟", "排队第 1"]);
    await expect(group(page, "更早")).toContainText("导出文件名被截断");

    // What happens there shows here as it happens.
    side.queen.say({
      type: "job",
      job: job("job-b", {
        title: "查首页加载变慢",
        taskId: "office-two",
        state: "done",
        updatedAt: ago(0),
        steps: [...jobs[1].steps, { at: ago(0), what: "done" }]
      })
    });
    await expect(card.locator(".queen-job-row").nth(1)).toContainText("已完成");
    await expect(group(page, "今天结束")).toContainText("查首页加载变慢");
    side.queen.say({ type: "job-gone", job: "job-c" });
    await expect(group(page, "进行中")).toHaveCount(0);

    await card.locator(".queen-job-row").first().click();
    await expect(pane(page).locator(".queen-course li")).toHaveText([
      /^派给公司电脑/,
      /^开始做/,
      /^提问：要读支付测试密钥/
    ]);
    await expect(pane(page).locator(".queen-asked")).toContainText("用来跑支付回归");
    await expect(pane(page).locator(".queen-reply strong")).toHaveText("支付测试密钥");
    await pane(page).getByRole("button", { name: "返回" }).click();
    await expect(group(page, "等你处理")).toBeVisible();

    await pane(page)
      .getByRole("button", { name: /^修复重复扣款/ })
      .click();
    await pane(page).getByRole("button", { name: "去公司电脑处理" }).click();
    await expect(page.getByRole("tab", { name: /^公司电脑/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('.conversation-item[data-task="office-one"]')).toHaveClass(/active/);
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
    await expect(pane(page)).toBeHidden();
  } finally {
    await side.stop();
  }
});

test("what Maestro said last is read at once for each job, and again when it ended meanwhile", async ({
  page
}) => {
  const jobs = [job("job-a", { title: "甲" }), job("job-b", { title: "乙", taskId: "b" })];
  const replies = { "job-a": "甲在跑测试", "job-b": "乙在查日志" };
  const side = await withQueen(page, { jobs, replies, history: turn(["job-a", "job-b"], "派了。") });
  try {
    await page.goto(side.here.base);
    await openQueen(page);
    const said = pane(page).locator(".queen-reply");
    const card = page.locator(".queen-job-row");
    await card.first().click();
    await expect(said).toContainText("甲在跑测试");
    // The next one is under way too; its words do not wait for the poll.
    await card.nth(1).click();
    await expect(said).toContainText("乙在查日志", { timeout: 3000 });
    // It ends while Queen is away; coming back brings its last words.
    replies["job-b"] = "乙查完了";
    const ended = {
      state: "done",
      updatedAt: ago(0),
      steps: [...jobs[1].steps, { at: ago(0), what: "done" }]
    };
    side.queen.say({ type: "jobs", jobs: [jobs[0], { ...jobs[1], ...ended }] });
    await expect(said).toContainText("乙查完了", { timeout: 3000 });

    // An ended job opened while its computer is away is read once that is back.
    side.queen.set(OFFICE, { online: false });
    await pane(page).getByRole("button", { name: "返回" }).click();
    await group(page, "今天结束").getByRole("button", { name: /^乙/ }).click();
    await expect(pane(page).getByRole("button", { name: "公司电脑 不在线" })).toBeVisible();
    await expect(said).toHaveCount(0);
    side.queen.set(OFFICE, { online: true });
    await expect(said).toContainText("乙查完了", { timeout: 3000 });
  } finally {
    await side.stop();
  }
});

test("a job on this computer opens here, and one on a computer that is away says so", async ({ page }) => {
  const side = await withQueen(page, {
    others: [{ id: HOME, name: "家里电脑", online: false }],
    jobs: [
      asking("job-a", "here-one", { computer: HERE, computerName: "MacBook Pro" }),
      job("job-b", { title: "跑夜间测试", taskId: "t", computer: HOME, computerName: "家里电脑" })
    ]
  });
  try {
    await page.goto(side.here.base);
    await openQueen(page);
    await expect(group(page, "进行中").locator(".queen-side-row")).toContainText("电脑不在线");
    await group(page, "进行中").locator(".queen-side-row").click();
    await expect(pane(page).getByRole("button", { name: "家里电脑 不在线" })).toBeDisabled();
    await pane(page).getByRole("button", { name: "返回" }).click();
    await group(page, "等你处理").getByRole("button", { name: "去处理" }).click();
    await expect(page.locator('.conversation-item[data-task="here-one"]')).toHaveClass(/active/);
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
  } finally {
    await side.stop();
  }
});

test("the files Queen made are listed by day and open where she keeps them", async ({ page }) => {
  const file = (name, at, path = `work/${name}`) => ({ name, path, size: 6144, at, turn: "t" });
  const side = await withQueen(page, {
    outputs: [
      file("本周发布说明.md", ago(0)),
      { ...file("演示.mp4", ago(0)), path: undefined, size: 60 * 1024 ** 2 },
      file("十月复盘.pptx", ago(60 * 24 * 60))
    ]
  });
  try {
    await page.goto(side.here.base);
    await openQueen(page);
    await expect(pane(page)).toContainText("还没有派出去的活");
    await pane(page).getByRole("tab", { name: "动态" }).press("ArrowRight");
    await expect(pane(page).getByRole("tab", { name: "产出" })).toBeFocused();
    await expect(group(page, "今天")).toContainText("本周发布说明.md");
    // One too large for the link says where to open it, and offers nothing that would fail.
    await expect(group(page, "今天").getByTitle(/超过 20 MB/)).toContainText("演示.mp4");
    await expect(group(page, "今天").getByRole("button")).toHaveCount(1);
    await expect(group(page, "更早")).toContainText("十月复盘.pptx");
    side.queen.say({ type: "outputs", outputs: [file("报价对比.csv", ago(0), "references/r")] });
    await expect(pane(page).locator(".queen-output")).toHaveCount(1);
    const asked = page.waitForRequest((request) => request.url().includes("/brain/preview"));
    await pane(page).getByRole("button", { name: "预览 报价对比.csv" }).click();
    expect(new URL((await asked).url()).searchParams.get("path")).toBe("references/r");
    await expect(page.getByRole("dialog", { name: "报价对比.csv" })).toBeVisible();
  } finally {
    await side.stop();
  }
});

test("the panel stays as it was left on a wide window and is a drawer on a narrow one", async ({ page }) => {
  const side = await withQueen(page, {
    jobs: [asking("job-a", "office-one")],
    history: turn(["job-a"], "派了。")
  });
  const toggle = page.locator("#queen-pane-toggle");
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(side.here.base);
    await expect(toggle).toBeHidden();
    await openQueen(page);
    await expect(pane(page)).toBeVisible();
    await toggle.click();
    await expect(pane(page)).toBeHidden();
    await expect(toggle).toHaveClass(/has-news/);
    await page.reload();
    await openQueen(page);
    await expect(pane(page)).toBeHidden();
    // A job in the conversation opens in the panel, so the panel comes with it.
    await page.locator(".queen-job-row").click();
    await expect(pane(page).locator(".queen-course")).toBeVisible();

    await page.setViewportSize({ width: 1100, height: 800 });
    await expect(pane(page)).toBeHidden();
    await toggle.click();
    await expect(pane(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(pane(page)).toBeHidden();
    await expect(toggle).toBeFocused();
    await toggle.click();
    await page.locator("#personal-agent-input").click();
    await expect(pane(page)).toBeHidden();
  } finally {
    await side.stop();
  }
});

test("the Queen toggle stays beside the Windows caption buttons throughout a panel switch", async ({
  page
}) => {
  const side = await withQueen(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(side.here.base);
    await page.evaluate(() => {
      document.documentElement.dataset.desktopPlatform = "win32";
      document.documentElement.dataset.titleBar = "overlay";
      // A browser tab has no native titlebar-area-width. Leave the caption buttons their own strip.
      document.querySelector(".app-titlebar").style.maxWidth = "calc(100vw - 138px)";
    });
    await openQueen(page);
    const toggle = page.locator("#queen-pane-toggle");
    await expect(toggle).toBeVisible();
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
    const { positions, states } = await toggle.evaluate(async (button) => {
      const layout = document.querySelector("#app-layout");
      const states = [layout.hasAttribute("data-queen-pane")];
      const samples = [button.getBoundingClientRect().x];
      for (let i = 0; i < 2; i++) {
        button.click();
        do {
          await new Promise(requestAnimationFrame);
          samples.push(button.getBoundingClientRect().x);
        } while (document.body.hasAttribute("data-layout-animating"));
        states.push(layout.hasAttribute("data-queen-pane"));
      }
      return { positions: samples, states };
    });
    expect(states).toEqual([states[0], !states[0], states[0]]);
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(1);
  } finally {
    await side.stop();
  }
});

test("an older Queen has no panel", async ({ page }) => {
  const side = await withQueen(page, {
    features: AGENT_FEATURES.filter((feature) => !["jobs", "outputs"].includes(feature))
  });
  try {
    await page.goto(side.here.base);
    await openQueen(page);
    await expect(page.locator("#personal-agent-conversation")).toBeVisible();
    await expect(page.locator("#queen-pane-toggle")).toBeHidden();
    await expect(pane(page)).toBeHidden();
  } finally {
    await side.stop();
  }
});

test("each computer's limits are read and changed on the devices page", async ({ page }) => {
  const side = await withQueen(page);
  const limits = async (dashboard) =>
    (await (await fixtureFetch(`${dashboard.base}/api/main-capacity`)).json()).settings;
  try {
    await page.goto(side.here.base);
    await page.locator("[data-pa-open]").hover();
    await page.locator("[data-pa-settings]").click();
    await page.getByRole("button", { name: /^设备/ }).click();
    const quota = (id) => page.locator(`[data-pa-quota="${id}"]`);
    await expect(quota(HERE)).toContainText("常驻 0 / 3");
    await expect(quota(OFFICE)).toContainText("接续 0 / 2");
    const before = await limits(side.here);
    await quota(OFFICE).getByRole("button", { name: "调整名额" }).click();
    const resident = quota(OFFICE).getByRole("group", { name: "常驻" });
    await resident.getByRole("button", { name: "增加" }).click();
    await resident.getByRole("button", { name: "增加" }).click();
    await expect(resident.locator("output")).toHaveText("5");
    await expect.poll(() => limits(side.office)).toEqual({ resident: 5, continuation: 2 });
    expect(await limits(side.here)).toEqual(before);

    // What was read before a change does not undo it, however late it comes.
    let answerLate;
    const held = new Promise((resolve) => (answerLate = resolve));
    const address = `**/personal-agent/computers/${OFFICE}/api/main-capacity`;
    const read = page.waitForRequest(
      (request) => request.url().includes(OFFICE) && request.url().endsWith("main-capacity"),
      {
        timeout: 15_000
      }
    );
    await page.route(address, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const stale = await limits(side.office);
      await held;
      await route.fulfill({ json: { settings: stale, running: [], queued: [] } });
    });
    await read;
    await resident.getByRole("button", { name: "增加" }).click();
    await expect.poll(() => limits(side.office)).toEqual({ resident: 6, continuation: 2 });
    const late = page.waitForResponse(
      (response) => response.request().method() === "GET" && response.url().includes(OFFICE)
    );
    answerLate();
    await late;
    await expect(resident.locator("output")).toHaveText("6");
    await page.unroute(address);

    // A refused change goes back to what stands, with the reason.
    await page.route(`**/personal-agent/computers/${OFFICE}/api/main-capacity`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 409, json: { error: "正在进行的比新名额多" } })
        : route.fallback()
    );
    await resident.getByRole("button", { name: "减少" }).click();
    await expect(resident.locator("output")).toHaveText("5");
    await expect(page.locator(".toast-card")).toContainText("正在进行的比新名额多");
    await expect(resident.locator("output")).toHaveText("6");
  } finally {
    await side.stop();
  }
});

test("a memory that cannot be read late does not close the one opened since", async ({ page }) => {
  const side = await withQueen(page);
  const entry = (name, description) => ({ name, description, updatedAt: "2026-12-20T08:00:00.000Z" });
  const gate = Promise.withResolvers();
  try {
    await page.route("**/personal-agent/memory", (route) =>
      route.fulfill({ json: { limit: 80, memories: [entry("first", "第一条"), entry("second", "第二条")] } })
    );
    await page.route("**/personal-agent/memory/first", async (route) => {
      await gate.promise;
      await route.fulfill({ status: 500, json: { error: "读不出来" } });
    });
    await page.route("**/personal-agent/memory/second", (route) =>
      route.fulfill({ json: { memory: { ...entry("second", "第二条"), body: "第二条的正文" } } })
    );
    await page.goto(side.here.base);
    await page.locator("[data-pa-open]").hover();
    await page.locator("[data-pa-settings]").click();
    await page.locator('[data-pa-section="memory"]').click();
    await page.locator('[data-pa-memory="second"]').click();
    const body = page.locator("[data-pa-memory-body]");
    await expect(body).toHaveValue("第二条的正文");
    const late = page.waitForResponse((response) => response.url().endsWith("/memory/first"));
    gate.resolve();
    await late;
    // Long enough for the answer to have been taken up.
    await page.waitForTimeout(300);
    await expect(body).toHaveValue("第二条的正文");
  } finally {
    gate.resolve();
    await side.stop();
  }
});
