import assert from "node:assert/strict";
import { test } from "node:test";
import { agentAvatar, agentDisplayName, agentName } from "../web/assets/agent-names.js";
import {
  AVATAR_PRESETS,
  avatarSources,
  selectedAvatar
} from "../web/assets/controllers/personal-agent-avatar.js";

test("Maestro keeps the main identity across old snapshots without renaming other agents", () => {
  assert.equal(agentDisplayName("main"), "Maestro");
  for (const name of ["Main", "Formicand", "main"])
    assert.equal(agentName({ agentId: "main", name }), "Maestro");
  assert.equal(agentName({ __main: true, name: "Main" }), "Maestro");
  assert.equal(agentName({ agentId: "custom", name: "Main" }), "Main");
});

test("a genus keeps its portrait within the task and Main keeps the silver core", () => {
  const file = (agentId) => /agents\/(\d+-[a-z]+)\.webp/.exec(agentAvatar(agentId))?.[1];
  const portraits = Array.from({ length: 9 }, (_, i) => file(`subagent_${i + 1}`));
  assert.equal(new Set(portraits).size, 9);
  assert.ok(portraits.every(Boolean));
  assert.equal(file("subagent_10"), file("subagent_1"));
  assert.equal(file("subagent-2"), file("subagent_2"));
  assert.equal(agentDisplayName("subagent_73"), "Atta A");
  assert.equal(file("subagent_73"), file("subagent_1"));
  assert.match(agentAvatar("main"), /brand\/overview\.webp/);
  assert.equal(agentAvatar(""), "");
});

test("each task gets a repeatable order of all nine portraits", () => {
  const draw = (taskId) => Array.from({ length: 9 }, (_, i) => agentAvatar("subagent_" + (i + 1), taskId));
  const first = draw("task-1");
  assert.equal(new Set(first).size, 9);
  assert.deepEqual(draw("task-1"), first);
  assert.notDeepEqual(draw("task-2"), first);
  assert.equal(agentAvatar("subagent-2", "task-1"), first[1]);
});

test("Queen offers the nine delegate portraits and retains uploads and legacy choices", () => {
  const presets = AVATAR_PRESETS.map((avatar) => avatarSources({ avatar }).light);
  const defaults = avatarSources({ avatar: "queen" });
  assert.match(defaults.light, /brand\/queen\.webp/);
  const delegates = Array.from({ length: 9 }, (_, i) => agentAvatar("subagent_" + (i + 1)));
  assert.equal(new Set(presets).size, 10);
  for (const path of presets.slice(1)) assert.ok(delegates.some((html) => html.includes(path)));
  for (let i = 10; i <= 15; i++) {
    const profile = { avatar: "ant-" + i };
    const selected = selectedAvatar(profile);
    assert.ok(AVATAR_PRESETS.includes(selected));
    assert.notEqual(selected, "queen");
    assert.deepEqual(avatarSources(profile), avatarSources({ avatar: selected }));
  }
  assert.deepEqual(avatarSources({ avatar: "unknown" }), defaults);
  const image = "data:image/png;base64,c2FtcGxl";
  assert.deepEqual(avatarSources({ avatar: "image", image }), { light: image, dark: image });
});
