import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { formicandRoleIdentity, projectFormicandSystemMessage } from "../dist/src/domain/agent-identity.js";

const { buildSystemPromptSections, buildSystemPromptState } = await import(
  new URL("./core/system-prompt.js", import.meta.resolve("@earendil-works/pi-coding-agent"))
);
function snapshot() {
  return {
    role: "system",
    content: "",
    timestamp: 123,
    sections: buildSystemPromptSections({ cwd: "/fixture", contextFiles: [], skills: [] })
  };
}

test("known SDK defaults project idempotently and preserve dynamic instructions", () => {
  const input = snapshot();
  input.sections.rules += "\nKeep this extra rule.";
  input.sections.tools = "User supplied tool instructions";
  const original = structuredClone(input);
  const output = projectFormicandSystemMessage(input);
  assert.equal(output.sections.preamble, formicandRoleIdentity("Main"));
  assert.equal(output.sections.docs, null);
  assert.equal(output.sections.rules, input.sections.rules);
  assert.equal(output.sections.tools, input.sections.tools);
  assert.equal(projectFormicandSystemMessage(output), output);
  assert.deepEqual(input, original);
  const paths = snapshot();
  paths.sections.docs = paths.sections.docs
    .replace(/- Main documentation: [^\n]+/, "- Main documentation: C:\\fixture\\README.md")
    .replace(/- Additional docs: [^\n]+/, "- Additional docs: /fixture with spaces/docs")
    .replace(/- Examples: [^\n]+/, "- Examples: /fixture/examples (extensions, custom tools, SDK)");
  assert.equal(projectFormicandSystemMessage(paths).sections.docs, null);
});

test("custom and unknown docs, empty identities and opaque forced prompts remain intact", () => {
  const mixed = snapshot();
  mixed.content = "User-added Pi instructions";
  assert.equal(projectFormicandSystemMessage(mixed), mixed);
  for (const forceSystemPrompt of ["User forced Pi identity", ""]) {
    const forced = {
      role: "system",
      ...buildSystemPromptState({ forceSystemPrompt, cwd: "/fixture", skills: [], contextFiles: [] }),
      timestamp: 1
    };
    assert.equal(projectFormicandSystemMessage(forced), forced);
  }
  const customized = snapshot();
  customized.sections.docs = customized.sections.docs.replace(
    "- Additional docs:",
    "User policy: preserve this instruction.\n- Additional docs:"
  );
  const projected = projectFormicandSystemMessage(customized);
  assert.equal(projected.sections.preamble, formicandRoleIdentity("Main"));
  assert.equal(projected.sections.docs, customized.sections.docs);
  for (const preamble of ["", undefined, null, "User selected a Pi identity"]) {
    const input = snapshot();
    input.sections.preamble = preamble;
    assert.equal(projectFormicandSystemMessage(input), input);
  }
  const unknown = snapshot();
  unknown.sections.docs = "<docs>\nAn unknown historical SDK template\n</docs>";
  assert.equal(projectFormicandSystemMessage(unknown).sections.docs, unknown.sections.docs);
  for (const input of [
    null,
    "pi",
    [],
    { role: "system", content: "User explicitly chose Pi" },
    { role: "system", sections: [] },
    { role: "system", sections: { docs: snapshot().sections.docs } }
  ])
    assert.equal(projectFormicandSystemMessage(input), input);
});
