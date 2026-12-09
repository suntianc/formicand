import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import {
  deleteMemory,
  listMemories,
  MEMORY_LIMITS,
  MEMORY_TYPES,
  memoryIndex,
  readMemory,
  writeMemory,
  type MemoryType
} from "../../src/kit/memory/memory-store.js";

const DESCRIPTION =
  "Your memory, kept across context windows and restarts. Save, without asking, what will still help later: " +
  "the owner's preferences, habits and circumstances (type user); a correction they gave or an approach they confirmed, with the reason (feedback); " +
  "plans, commitments and matters still open (project); where outside information lives (reference). " +
  "Do not save what only matters to this exchange. Update an existing memory instead of adding a near-duplicate, and delete one that proved wrong. " +
  "The index is in your system prompt and in each handoff; read a memory before relying on it.";

/** The brain's memories: one scope, in the data home's `memory/` folder. */
export function memoryDirectory(home: string): string {
  return join(home, "memory");
}

/** The index of everything saved, for the system prompt and the handoff page; empty when nothing is. */
export async function brainMemoryIndex(directory: string): Promise<string> {
  return memoryIndex([{ label: "Memories", entries: await listMemories(directory) }]);
}

export function registerMemoryTool(pi: ExtensionAPI, directory: string) {
  pi.registerTool({
    name: "memory",
    label: "Memory",
    description: DESCRIPTION,
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("read"),
        Type.Literal("write"),
        Type.Literal("delete")
      ]),
      name: Type.Optional(
        Type.String({
          maxLength: 64,
          description: "Lowercase letters, digits and hyphens. write replaces a memory of the same name."
        })
      ),
      type: Type.Optional(Type.Union(MEMORY_TYPES.map((type) => Type.Literal(type)))),
      description: Type.Optional(
        Type.String({ maxLength: MEMORY_LIMITS.description, description: "One line for the index." })
      ),
      body: Type.Optional(
        Type.String({
          maxLength: MEMORY_LIMITS.body,
          description: "The fact; for feedback and project add why it holds and how to apply it."
        })
      )
    }),
    async execute(_id, params) {
      const result = await run(directory, params);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    }
  });
}

async function run(
  directory: string,
  params: { action: string; name?: string; type?: MemoryType; description?: string; body?: string }
): Promise<Record<string, unknown>> {
  const named = () => {
    if (!params.name) throw new Error(`${params.action} needs the memory's name`);
    return params.name;
  };
  if (params.action === "list") {
    const entries = await listMemories(directory);
    return { memories: entries, usage: `${String(entries.length)}/${String(MEMORY_LIMITS.entries)}` };
  }
  if (params.action === "read") {
    const memory = await readMemory(directory, named());
    if (!memory) throw new Error(`There is no memory named ${named()}`);
    return { memory };
  }
  if (params.action === "delete") return { deleted: await deleteMemory(directory, named()) };
  if (!params.type) throw new Error("write needs the memory's type");
  const memory = await writeMemory(directory, {
    name: named(),
    type: params.type,
    description: params.description ?? "",
    body: params.body ?? ""
  });
  return { memory };
}
