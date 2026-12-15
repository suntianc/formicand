const SOURCE_TITLE_CHARS = 200;

/** Keep the page a successful visit actually read before its body is summarized for the conversation. */
export function visitSource(record: Record<string, unknown>): { url: string; title?: string } | undefined {
  if (record.toolName !== "visit" || record.isError === true) return;
  const result = record.result;
  if (!result || typeof result !== "object" || !("details" in result)) return;
  const { details } = result;
  if (!details || typeof details !== "object" || !("url" in details) || typeof details.url !== "string")
    return;
  const title =
    "title" in details && typeof details.title === "string" ? details.title.replace(/\s+/g, " ").trim() : "";
  if (!title) return { url: details.url };
  return {
    url: details.url,
    title: title.length > SOURCE_TITLE_CHARS ? `${title.slice(0, SOURCE_TITLE_CHARS)}…` : title
  };
}
