/**
 * Report a background failure once per key until that key succeeds again, so a
 * lasting outage leaves one line per project or folder instead of one per pass.
 */
export function createFailureLog() {
  const last = new Map<string, string>();
  return {
    report(key: string, error: unknown, describe: (failure: string) => string): void {
      const failure = error instanceof Error ? error.message : String(error);
      if (last.get(key) === failure) return;
      last.set(key, failure);
      console.error(`[formicand] ${describe(failure)}`);
    },
    clear(key: string): void {
      last.delete(key);
    }
  };
}
