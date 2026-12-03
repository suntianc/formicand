/**
 * Secrets in an MCP server Main proposes.
 *
 * Main writes each secret as `{{secret:LABEL}}` inside a string of the entry
 * (an environment value, a header, an argument). The confirmation card asks the
 * user for every label, and the backend fills them in only when it saves the
 * confirmed entry, so a secret never passes through Main, the conversation or
 * the question record.
 */
const PLACEHOLDER = /\{\{secret:([A-Za-z0-9_.-]{1,64})\}\}/g;
const VALUE_LIMIT = 4096;

function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, change)]));
  return value;
}

/** The labels an entry asks for, in the order they first appear. */
export function mcpSecretLabels(config: unknown): string[] {
  const labels = new Set<string>();
  mapStrings(config, (text) => {
    for (const match of text.matchAll(PLACEHOLDER)) labels.add(match[1]);
    return text;
  });
  return [...labels];
}

/** The entry with every placeholder replaced by the value typed for its label. */
export function fillMcpSecrets<T>(config: T, values: Readonly<Record<string, string>>): T {
  return mapStrings(config, (text) =>
    text.replace(PLACEHOLDER, (placeholder, label: string) => values[label] ?? placeholder)
  ) as T;
}

/** The typed values, exactly one non-empty single-line value per label, or why they are not. */
export function mcpSecretValues(
  labels: readonly string[],
  raw: unknown
): { values: Record<string, string> } | { error: string } {
  if (raw === undefined && labels.length === 0) return { values: {} };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "请填写密钥" };
  const entries = Object.entries(raw as Record<string, unknown>);
  const unknown = entries.find(([label]) => !labels.includes(label));
  if (unknown) return { error: `卡片上没有密钥 ${unknown[0]}` };
  const values: Record<string, string> = {};
  for (const label of labels) {
    const value = (raw as Record<string, unknown>)[label];
    if (typeof value !== "string" || !value.trim()) return { error: `请填写 ${label}` };
    if (value.length > VALUE_LIMIT || /[\r\n\0]/.test(value))
      return { error: `${label} 需为单行，且不超过 ${VALUE_LIMIT} 个字符` };
    values[label] = value;
  }
  return { values };
}

/**
 * Text that may echo a secret back, such as a failed server's error, with every
 * value hidden as typed, URL-encoded or base64. A value under four characters
 * is left alone: hiding it would blank out ordinary words, and it hides nothing.
 */
export function withoutMcpSecrets(text: string, values: Readonly<Record<string, string>>): string {
  let hidden = text;
  for (const value of Object.values(values)) {
    if (value.length < 4) continue;
    for (const form of new Set([value, encodeURIComponent(value), Buffer.from(value).toString("base64")]))
      hidden = hidden.split(form).join("***");
  }
  return hidden;
}
