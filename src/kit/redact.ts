/** Preserve token counts and tool schemas; redact credential values, not broad key substrings. */
export function sanitizeRecording(value: unknown, secrets: readonly string[] = []): unknown {
  if (typeof value === "string") {
    const replaced = secrets
      .filter(Boolean)
      .reduce((text, secret) => text.split(secret).join("[REDACTED]"), value);
    // Wire tool arguments and structured tool results are often JSON-encoded strings.
    // Preserve their exact representation unless a nested credential needs redaction.
    if (/^\s*[\[{]/.test(value)) {
      try {
        const parsed = JSON.parse(value);
        const sanitized = sanitizeRecording(parsed, secrets);
        if (JSON.stringify(sanitized) !== JSON.stringify(parsed)) return JSON.stringify(sanitized);
        // eslint-disable-next-line no-restricted-syntax -- 该字符串只是形如 JSON 的普通文本，解析失败时按脱敏后的原文本返回，不改变记录内容
      } catch {
        // Plain text that resembles JSON remains plain text.
      }
    }
    return replaced;
  }
  if (Array.isArray(value)) return value.map((child) => sanitizeRecording(child, secrets));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      /^(api[_-]?key|authorization|password|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret)$/i.test(
        key
      ) && typeof child === "string"
        ? "[REDACTED]"
        : sanitizeRecording(child, secrets)
    ])
  );
}
