import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  createLoadSkillTool,
  discoverSkills,
  type SkillMetadata
} from "../../src/kit/skills/skill-catalog.js";
import { skillsDirectory } from "./installed.js";

/** The skills the owner installed, read once per brain process; an install restarts the brain. */
export function brainSkills(home: string): Promise<SkillMetadata[]> {
  return discoverSkills([skillsDirectory(home)]);
}

/** `load_skill`: the instructions of one installed skill, with its folder and scripts. */
export function registerSkillTool(pi: ExtensionAPI, skills: SkillMetadata[]) {
  const tool = createLoadSkillTool(skills);
  pi.registerTool({
    name: "load_skill",
    label: "Load Skill",
    description:
      "Load the full instructions of one installed skill by its name in the skill list, before doing the kind of work it describes. It also returns the skill's folder and scripts, which you may read and run.",
    parameters: Type.Object({ name: Type.String({ description: "The skill's name in the skill list." }) }),
    async execute(_id, params) {
      const result = await tool.execute(params);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    }
  });
}
