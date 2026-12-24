import { Type } from "typebox";
import { z } from "zod";

type Schema = z.core.JSONSchema.JSONSchema;
type Variant = { operation: string; schema: Schema };

// Pi checks the operation-specific requirements locally. Providers that reject
// root unions still receive all fields and the required arguments per operation.
export function handoffSchema(input: z.ZodType) {
  const source = z.toJSONSchema(input);
  if (!source.oneOf?.length) throw new Error("Expected the handoff operation union");
  const fields = new Map<string, Variant[]>();
  const operations = new Set<string>();
  const required: string[] = [];
  const anyOf = source.oneOf.map((branch) => {
    const discriminator = branch.properties?.operation;
    const operation = typeof discriminator === "object" && discriminator.const;
    if (typeof operation !== "string" || operations.has(operation) || !branch.required?.includes("operation"))
      throw new Error("Invalid or duplicate handoff operation");
    operations.add(operation);
    const args = branch.required.filter((key) => key !== "operation");
    if (args.length) required.push(operation + "(" + args.join(",") + ")");
    for (const [key, schema] of Object.entries(branch.properties ?? {})) {
      if (key === "operation") continue;
      if (typeof schema === "boolean") throw new Error("Missing schema for " + key);
      const values = fields.get(key) ?? [];
      values.push({ operation, schema });
      fields.set(key, values);
    }
    return { properties: { operation: discriminator }, required: branch.required };
  });
  return Type.Unsafe<unknown>({
    $schema: source.$schema,
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [...operations],
        description:
          "Required arguments: " + required.join(", ") + ". Use only the selected operation's fields."
      },
      ...Object.fromEntries([...fields].map(([key, variants]) => [key, mergeField(key, variants)]))
    },
    additionalProperties: false,
    required: ["operation"],
    anyOf
  });
}

function mergeField(key: string, variants: Variant[]): Schema {
  const first = variants[0].schema;
  if (variants.every(({ schema }) => JSON.stringify(schema) === JSON.stringify(first))) return first;
  // Preserve each actual range for execution. Merge only compatible strings,
  // retaining the platform's own bounds (notably URL, elementId and value).
  const bounds = variants.map(({ operation, schema }) => {
    const { description, minLength = 0, maxLength, ...shape } = schema;
    if (shape.type !== "string" || maxLength === undefined)
      throw new Error("Incompatible handoff field: " + key);
    return { operation, shape, minLength, maxLength, description };
  });
  const shape = bounds[0].shape;
  if (bounds.some((field) => JSON.stringify(field.shape) !== JSON.stringify(shape)))
    throw new Error("Incompatible handoff string formats: " + key);
  const description =
    key === "elementId"
      ? "Full control.id from the latest working observe. Optional for press, type, paste and scroll. For upload choose a file field or its chooser button."
      : bounds.map((v) => v.operation + " " + v.minLength + "–" + v.maxLength).join(", ") + " characters.";
  return {
    ...shape,
    minLength: Math.min(...bounds.map((v) => v.minLength)),
    maxLength: Math.max(...bounds.map((v) => v.maxLength)),
    description
  };
}
