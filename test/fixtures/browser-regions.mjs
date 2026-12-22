import assert from "node:assert/strict";
import { CuaScriptController } from "../../dist/src/tools/cua-script.js";
import { handoffText } from "../../dist/src/kit/browser/observation-format.js";

// Exercise the installed extension and native transport on a working tab.
export async function verifyRegions({ execute, tab, pageId }) {
  const run = (fields) => execute({ operation: "observe", pageId, ...fields });
  const read = async (fields) => {
    const answer = await run(fields);
    assert.equal(answer.ok, true, answer.text);
    assert.ok(
      JSON.stringify(answer.text).length <= 10600,
      "observation exceeded the double-serialized limit"
    );
    const view = JSON.parse(answer.text);
    if (view.nextCursor) assert.ok(["ordinary", "list", "detail"].includes(view.cursorKind));
    return view;
  };
  const scope = "document";
  const list = (options) => read({ query: { read: "regionList", scope, role: "row", ...options } });
  const detail = (regionRef) => read({ query: { read: "region", scope, regionRef } });
  const stale = async (cursor) => assert.equal((await run({ cursor })).errorCode, "stale_cursor");
  const lost = async (regionRef) =>
    assert.equal((await run({ query: { read: "region", scope, regionRef } })).errorCode, "stale_target");
  const html = (body) =>
    tab.evaluate((body) => {
      document.body.innerHTML = body;
      window.scrollTo(0, 0);
    }, body);
  await tab.evaluate(() => {
    document.body.innerHTML =
      "<table><tbody>" +
      Array.from(
        { length: 600 },
        (_, i) =>
          "<tr><th scope=row>订单 " + i + "</th><td>期限 " + i + " 天</td><td><button>明细</button></td></tr>"
      ).join("") +
      "</tbody></table>";
    window.scrollTo(0, 0);
  });
  const first = await read({ query: { read: "regionList", role: "row" } });
  assert.equal(first.coverage.scope, "viewport");
  assert.equal(first.regions.length, 10);
  assert.equal(
    first.regions.some((r) => r.label === "订单 598"),
    false
  );
  const order = await list({ name: "订单 598" });
  assert.equal(order.coverage.scanLimited, undefined);
  assert.deepEqual(
    order.regions.map((item) => item.label),
    ["订单 598"]
  );
  const body = await detail(order.regions[0].regionRef);
  assert.match(body.text, /期限 598 天/);
  assert.doesNotMatch(body.text, /597|599/);
  assert.deepEqual(
    body.controls.map((c) => c.name),
    ["明细"]
  );
  assert.match(body.controls[0].id, /^[\da-f-]{36}\/0$/u);
  const partial = await list({ name: "订单 12", exact: false, limit: 2 });
  assert.equal(partial.coverage.matches, 11);
  assert.deepEqual(
    partial.regions.map((x) => x.label),
    ["订单 12", "订单 120"]
  );
  assert.equal(partial.cursorKind, "list");
  assert.equal((await read({ cursor: partial.nextCursor })).regions[0].label, "订单 121");
  await lost(partial.regions[0].regionRef);
  await html('<div role="grid" aria-rowcount="500"><div role=row aria-label="订单 100">可见</div></div>');
  assert.equal((await list({ name: "订单 598" })).coverage.virtualized, true);
  await html(
    "<table><tr><td><input type=checkbox></td><td>1</td><td>Pending</td><td>Alpha</td><td>1/200</td></tr>" +
      "<tr><td><input type=checkbox></td><td>2</td><td>Closed</td><td>Beta</td><td>2/200</td></tr>" +
      '<tr><td><input value="private"></td><td>3</td><td>Pending</td><td hidden>hidden</td><td>3/200</td></tr></table>'
  );
  const fallback = await list();
  assert.deepEqual(
    fallback.regions.map((item) => item.label),
    ["Alpha", "Beta", undefined]
  );
  assert.equal(fallback.coverage.unlabeled, 1);
  assert.doesNotMatch(JSON.stringify(fallback), /private|hidden/);
  await html(
    '<table><tr aria-label="订单条目"><th scope=row>订单 120 <span>0/200</span></th>' +
      "<td><button>详情</button></td></tr></table>"
  );
  const [entry] = (await list()).regions;
  assert.equal(entry.label, "订单条目");
  await tab.evaluate(() => (document.querySelector("th span").textContent = "5/200"));
  const sameOrder = await detail(entry.regionRef);
  assert.match(sameOrder.text, /5\/200/);
  await tab.evaluate(() => (document.querySelector("th").firstChild.data = "订单 121 "));
  await lost(entry.regionRef);
  assert.equal(
    (await execute({ operation: "click", pageId, elementId: sameOrder.controls[0].id })).dispatchStatus,
    "not_sent"
  );
  const grid = (n) =>
    "<table><thead><tr><th>商品</th><th>订单号</th></tr></thead><tbody>" +
    n.map((value, i) => "<tr><th scope=row>商品 " + i + "</th><td>" + value + "</td></tr>").join("") +
    "</tbody></table>";
  const keyColumn = "订单号";
  await html(grid(["001200", "00120", "0012"]) + grid(["00120", "Other"]));
  const selected = await list({ keyColumn, name: "00120", exact: false });
  assert.deepEqual(
    selected.regions.map((r) => r.context),
    ["00120", "00120", "001200"]
  );
  assert.deepEqual(
    selected.regions.map((r) => r.label),
    ["商品 1", "商品 0", "商品 0"]
  );
  assert.equal((await list({ keyColumn, name: "商品 0" })).coverage.matches, 0);
  const matches = await list({ keyColumn, name: "00120", limit: 1 });
  assert.equal(matches.coverage.matches, 2);
  await tab.evaluate(() =>
    document.querySelector("table thead tr").prepend(document.querySelector("table thead tr").lastChild)
  );
  await stale(matches.nextCursor);
  await lost(matches.regions[0].regionRef);
  await html(
    grid(["00120"]).replace("商品</th>", "订单号</th>") +
      grid(["00120"]).replace("<td>", "<td colspan=2>") +
      grid(["00120"]).replace("订单号", "订单号后缀") +
      grid(['<input value="00120">'])
  );
  const refused = await list({ keyColumn, name: "00120", exact: false });
  assert.equal(refused.coverage.matches, 0);
  assert.equal(refused.coverage.unresolvedColumns, 4);
  await html(
    grid(["00120", "00121"]).replace("</tbody>", "<tr><td colspan=2>合计</td></tr></tbody>") +
      grid(["00120" + " ".repeat(1200) + "X"])
  );
  const unmerged = await list({ keyColumn, name: "00120" });
  assert.deepEqual(
    unmerged.regions.map((r) => r.context),
    ["00120"]
  );
  assert.equal(unmerged.coverage.unresolvedColumns, 2);
  assert.equal(unmerged.coverage.summaryLimited, true);
  assert.doesNotMatch((await detail(unmerged.regions[0].regionRef)).text, /X/);
  await html(
    "<div role=grid aria-colcount=8><div role=row><span role=columnheader aria-colindex=4>订单号</span></div>" +
      "<div role=row><span role=gridcell aria-colindex=4>00120</span></div>" +
      "<div role=row><span role=gridcell aria-colindex=3>00120</span></div></div>"
  );
  const aria = await list({ keyColumn });
  assert.deepEqual(
    aria.regions.map((r) => r.label),
    ["00120"]
  );
  assert.equal(aria.coverage.unresolvedColumns, 1);
  await html(
    '<div role="grid"><div role="row" aria-colindex="1"><span role="columnheader">订单号</span></div>' +
      '<div role="row" aria-colindex="3"><span role="gridcell">00120</span></div></div>'
  );
  assert.equal((await list({ keyColumn })).coverage.unresolvedColumns, 1);
  await verifyKeyedRow({ tab, execute, html, list, detail, read, run, stale, pageId });
  await verifyOrderNotes({ tab, execute, pageId, html, run });
  await verifyCursorChains({ tab, execute, pageId, html, list, detail, read, run, lost, stale });
}

// One read finds a row by a column and returns its details, wherever the row is.
async function verifyKeyedRow({ tab, execute, html, list, detail, read, run, stale, pageId }) {
  const keyColumn = "订单号";
  const key = (name, more) => ({ query: { read: "region", keyColumn, name, ...more } });
  await html(
    "<table><thead><tr><th>商品</th><th>订单号</th><th>备注</th><th>操作</th></tr></thead><tbody>" +
      Array.from(
        { length: 300 },
        (_, i) =>
          "<tr><th scope=row>商品 " +
          (i % 7) +
          "</th><td>" +
          String(i).padStart(5, "0") +
          "</td><td>" +
          (i === 250 ? "说明".repeat(9000) : "期限 " + i + " 天") +
          "</td><td><button>明细</button><input type=checkbox aria-label=核对></td></tr>"
      ).join("") +
      "<tr><th scope=row>重复</th><td>00001</td><td>另一行</td><td></td></tr></tbody></table>"
  );
  const row = await read(key("00280"));
  assert.equal(row.coverage.scope, "document");
  assert.match(row.text, /00280[^]*期限 280 天/);
  assert.doesNotMatch(row.text, /00279|00281/);
  assert.deepEqual(
    row.controls.map((control) => control.name),
    ["明细", "核对"]
  );
  // Reading by key neither needs nor replaces the references of an earlier list.
  const { regions } = await list({ keyColumn, name: "0029", exact: false });
  await read(key("00280", { role: "row", scope: "document" }));
  assert.match((await detail(regions[0].regionRef)).text, /期限 29 天/);
  assert.match((await detail(regions[1].regionRef)).text, /期限 290 天/);
  const long = await read(key("00250"));
  assert.equal(long.cursorKind, "detail");
  const more = await read({ cursor: long.nextCursor });
  assert.match(more.text, /说明/);
  assert.equal((await run(key("00001"))).errorCode, "ambiguous_target");
  const missing = await run(key("99999"));
  assert.equal(missing.errorCode, "region_not_found");
  assert.equal(missing.dispatchStatus, "not_sent");
  assert.equal((await run(key("00280", { scope: "viewport" }))).errorCode, "region_not_found");
  assert.match(
    (await run({ query: { read: "region", keyColumn: "没有此列", name: "00280" } })).text,
    /301 行无法对应到这一列/
  );
  // The control belongs to the row with this key, not to its place in the table.
  const current = await read(key("00280"));
  await tab.evaluate(() => {
    document.querySelector("tbody tr:nth-child(281) td").textContent = "77777";
  });
  assert.equal(
    (await execute({ operation: "click", pageId, elementId: current.controls[0].id })).dispatchStatus,
    "not_sent"
  );
  const again = await read(key("00250"));
  await tab.evaluate(() => {
    document.querySelector("tbody tr:nth-child(251) td").textContent = "88888";
  });
  await stale(again.nextCursor);
  await tab.evaluate(() => {
    document.addEventListener("click", (event) => {
      window.clickedRow = event.target.closest("tr").cells[1].textContent;
    });
  });
  const { controls } = await read(key("00200"));
  const clicked = await execute({ operation: "click", pageId, elementId: controls[0].id });
  assert.equal(clicked.dispatchStatus, "sent", clicked.text);
  assert.equal(await tab.evaluate(() => window.clickedRow), "00200");
}

async function verifyOrderNotes({ tab, execute, pageId, html, run }) {
  await html(
    "<table><thead><tr><th>商品</th><th>订单号</th><th>期限</th><th>备注</th></tr></thead><tbody>" +
      [120, 121]
        .map(
          (n) =>
            '<tr><th scope="row">订单 ' +
            n +
            "</th><td>00" +
            n +
            "</td><td>退款期限 " +
            (n === 120 ? 14 : 30) +
            ' 天</td><td><input aria-label="备注" value="' +
            (n === 120 ? "" : "用户草稿") +
            '"></td></tr>'
        )
        .join("") +
      "</tbody></table>"
  );
  const calls = [];
  const vm = new CuaScriptController();
  try {
    const result = await vm.execute(
      {
        code: `const p=cua.chrome.use(${JSON.stringify(pageId)});
      const rows=await p.observe({query:{read:"regionList",role:"row",keyColumn:"订单号",limit:1}});
      const detail=page=>p.observe({query:{read:"region",regionRef:page.regions[0].regionRef}});
      const first=await detail(rows);
      const second=await detail(await p.observe({cursor:rows.nextCursor}));
      const within={role:"row",name:"订单 120"};
      const note=()=>p.observe({query:{read:"value",name:"备注",within}});
      if(!first.text.includes("订单 120") || !second.text.includes("订单 121") || (await note()).value!=="") return;
      const wrote=await p.fill({role:"textbox",name:"备注",within},"14 天");
      return [first.text,second.text,wrote.valueMatchesInput,(await note()).value];`
      },
      async (_, cmd) => {
        calls.push(cmd.query?.read ?? (cmd.cursor ? "cursor" : cmd.operation));
        return handoffText(cmd, await execute(cmd));
      }
    );
    assert.deepEqual(
      result.details.value,
      ["订单 120\n00120\n退款期限 14 天", "订单 121\n00121\n退款期限 30 天", true, "14 天"],
      result.details.error
    );
    assert.deepEqual(calls, [
      "regionList",
      "region",
      "cursor",
      "region",
      "value",
      "observe",
      "fill",
      "value"
    ]);
  } finally {
    await vm.dispose();
  }
  assert.deepEqual(await tab.locator("input").evaluateAll((fields) => fields.map((f) => f.value)), [
    "14 天",
    "用户草稿"
  ]);
  await tab.evaluate(() => {
    document.querySelector("tbody tr:last-child th").textContent = "订单 120";
  });
  const query = { read: "value", name: "备注", within: { role: "row", name: "订单 120" } };
  assert.equal((await run({ query })).errorCode, "field_unreadable");
}

async function verifyCursorChains({ tab, execute, pageId, html, list, detail, read, run, lost, stale }) {
  const scope = "document";
  await html(
    '<input aria-label="外部草稿" value="working draft"><table><tbody>' +
      [120, 121, 122]
        .map(
          (n) =>
            "<tr><th scope=row>订单 " +
            n +
            "</th><td><span>0/200</span><button>详细 " +
            n +
            "</button>" +
            "<em data-sensitive>敏感" +
            n +
            '</em><em hidden>不可见</em><input aria-label="备注" value="草稿' +
            n +
            '">' +
            '<textarea aria-label="说明">未保存</textarea><select aria-label="选择"><option selected value="private">秘密</option></select>' +
            '<input type=password aria-label="密码" value="口令"><div contenteditable aria-label="编辑器">正在编辑</div>' +
            "<p>" +
            '正文"\\🪴'.repeat(2400) +
            "</p></td></tr>"
        )
        .join("") +
      "</tbody></table>"
  );
  const ordinary = () => read({ query: { role: "button", limit: 1, scope } });
  const batch = await list({ limit: 2 });
  assert.equal(batch.cursorKind, "list");
  const [first, second] = batch.regions.map((r) => r.regionRef);
  const record = await detail(first);
  assert.equal(record.cursorKind, "detail");
  assert.match(record.text, /订单 120/);
  assert.doesNotMatch(
    JSON.stringify(record),
    /订单 121|详细 121|不可见|草稿|敏感|未保存|秘密|private|口令|正在编辑|密码/
  );
  const page = await ordinary();
  assert.equal(page.cursorKind, "ordinary");
  assert.deepEqual((await read({ query: { read: "value", name: "外部草稿" } })).value, "working draft");
  await stale(page.nextCursor);
  const continuation = await read({ cursor: record.nextCursor });
  assert.equal(continuation.cursorKind, "detail");
  const next = await detail(second);
  await stale(continuation.nextCursor);
  const ordinaryPage = await ordinary();
  const last = await read({ cursor: batch.nextCursor });
  assert.equal(last.regions[0].label, "订单 122");
  assert.equal(last.nextCursor, undefined);
  assert.equal(last.cursorKind, undefined);
  await lost(first);
  await lost(second);
  await stale(next.nextCursor);
  await stale(batch.nextCursor);
  const competitors = await Promise.all([
    run({ cursor: ordinaryPage.nextCursor }),
    run({ cursor: ordinaryPage.nextCursor })
  ]);
  assert.equal(competitors.filter((r) => r.ok).length, 1);
  assert.equal(competitors.filter((r) => r.errorCode === "stale_cursor").length, 1);
  const successor = JSON.parse(competitors.find((r) => r.ok).text);
  await stale(crypto.randomUUID());
  assert.equal((await read({ cursor: successor.nextCursor })).controls[0].name, "详细 122");
  const oldId = record.controls[0].id;
  assert.equal((await execute({ operation: "click", pageId, elementId: oldId })).dispatchStatus, "not_sent");

  await tab.evaluate(() => (document.querySelector("tr").insertCell(1).textContent = "退款期限 14 天"));
  const reference = (await list({ limit: 1 })).regions[0].regionRef;
  const before = await detail(reference);
  await tab
    .locator("tr")
    .first()
    .locator("span")
    .evaluate((el) => {
      el.textContent = "5/200";
    });
  await stale(before.nextCursor);
  const updated = await detail(reference);
  assert.match(updated.text, /5\/200/);
  await tab.evaluate(() => {
    document.querySelector("td").textContent = "退款期限 30 天";
  });
  await stale(updated.nextCursor);
  assert.match((await detail(reference)).text, /退款期限 30 天/);
  await tab.evaluate(() => {
    document.querySelector("th").textContent = "订单 777";
  });
  await lost(reference);
  await tab.evaluate(() => {
    document.querySelector("th").textContent = "订单 120";
  });
  await lost(reference);
  const fresh = (await list({ limit: 1 })).regions[0].regionRef;
  await tab.evaluate(() => {
    const row = document.querySelector("tr");
    row.replaceWith(row.cloneNode(true));
  });
  await lost(fresh);
  const byName = { read: "region", scope, within: { role: "row", name: "订单 120" } };
  const independent = await read({ query: byName });
  const later = await list({ limit: 1 });
  await read({ cursor: later.nextCursor });
  assert.equal((await read({ cursor: independent.nextCursor })).cursorKind, "detail");
  await tab.evaluate(() => {
    document.querySelector("tr").after(document.querySelector("tr").cloneNode(true));
  });
  assert.equal((await run({ query: byName })).errorCode, "stale_target");

  const body = '长正文"\\🪴'.repeat(3500);
  const buttons = Array.from({ length: 75 }, (_, i) => "明细 " + i);
  await html(
    '<section aria-label="订单 127"><p>' +
      body +
      "</p>" +
      buttons.map((b) => "<button>" + b + "</button>").join("") +
      '<label id="a">说明<span role="spinbutton">草稿内容</span></label><input aria-labelledby="a" value="草稿值">' +
      '<button aria-labelledby="outside" title="提交"></button></section><div id="outside">邻行内容</div>'
  );
  let part = await detail((await list({ role: "region" })).regions[0].regionRef);
  const pieces = [],
    names = [];
  for (let i = 0; ; i++) {
    assert.ok(i < 30, "pagination must make progress");
    assert.doesNotMatch(JSON.stringify(part), /草稿|邻行/);
    pieces.push(part.text);
    names.push(...part.controls.map((c) => c.name));
    if (!part.nextCursor) break;
    assert.equal(part.cursorKind, "detail");
    part = await read({ cursor: part.nextCursor });
  }
  assert.equal(part.truncated, false);
  assert.equal(
    pieces.join("") === [body, ...buttons, "说明"].join("\n"),
    true,
    "body must round trip without gaps or duplicates"
  );
  assert.deepEqual(names, [...buttons, "说明", "提交"]);

  await html(
    '<form aria-label="退款"><button type=button>确认</button><p>退款规则</p></form>' +
      '<div id="items"><div><h2>甲</h2><p>一</p></div><div><h2>乙</h2><p>二</p></div></div>' +
      '<div>普通内容</div><dialog aria-label="详情"><button>关闭</button></dialog>'
  );
  const regions = await list({ role: undefined });
  assert.deepEqual(
    regions.regions.map((r) => r.label),
    ["退款", "甲", "乙"]
  );
  await tab.evaluate(() => document.querySelector("dialog").showModal());
  assert.deepEqual(
    (await list({ role: undefined })).regions.map((r) => r.label),
    ["详情"]
  );
  await tab.evaluate(() => document.querySelector("dialog").close());
  const form = await detail((await list({ role: "form" })).regions[0].regionRef);
  await tab.evaluate(() => document.querySelector("form").setAttribute("aria-label", "其他订单"));
  const refused = await execute({ operation: "click", pageId, elementId: form.controls[0].id });
  assert.equal(refused.dispatchStatus, "not_sent");
  await tab.evaluate(() => document.querySelector("form").setAttribute("aria-label", "退款"));
  const vm = new CuaScriptController();
  try {
    const reply = await vm.execute(
      {
        code:
          "const page=cua.chrome.use(" +
          JSON.stringify(pageId) +
          ");" +
          'const list=await page.observe({query:{read:"regionList",scope:"document",limit:1}});' +
          'const item=await page.observe({query:{read:"region",regionRef:list.regions[0].regionRef}});' +
          "const second=await page.observe({cursor:list.nextCursor});" +
          "return [list.cursorKind,item.text,item.controls[0].name,second.regions[0].label]"
      },
      async (_, args) => handoffText(args, await execute(args))
    );
    assert.deepEqual(
      reply.details.value,
      ["list", "确认\n退款规则", "确认", "甲"],
      JSON.stringify(reply.details)
    );
  } finally {
    await vm.dispose();
  }
  // A stale read is harmless to the latest successful set, including IDs.
  const item = await detail((await list({ role: "form" })).regions[0].regionRef);
  await stale(crypto.randomUUID());
  await tab.evaluate(() => {
    window.checkedHits = 0;
    document.querySelector("button").onclick = (e) => {
      e.preventDefault();
      window.checkedHits++;
    };
  });
  const click = await execute({ operation: "click", pageId, elementId: item.controls[0].id });
  assert.equal(click.dispatchStatus, "sent", click.text);
  assert.equal(await tab.evaluate(() => window.checkedHits), 1);
  await html(
    '<iframe srcdoc="<ul><li aria-label=Child><input aria-label=Child></li></ul>"></iframe>' +
      '<ul><li aria-label="Parent">另外一项</li></ul>'
  );
  const child = tab.frameLocator("iframe").locator("input");
  await child.focus();
  await tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 20)));
  const embedded = await list({ role: "listitem", limit: 1 });
  assert.equal(embedded.regions[0].label, "Child");
  await child.press("a");
  await stale(embedded.nextCursor);
  await lost(embedded.regions[0].regionRef);
  const replaced = await list({ role: "listitem", limit: 1 });
  await tab.evaluate(() => {
    document.querySelector("iframe").srcdoc = "<p>changed</p>";
  });
  await tab.frameLocator("iframe").getByText("changed").waitFor({ state: "attached" });
  await lost(replaced.regions[0].regionRef);
  await stale(replaced.nextCursor);
}
