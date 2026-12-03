/**
 * A `.catch` handler for a read whose file or folder may not exist yet: a
 * missing path reads as `value`, and any other failure is rethrown, so an
 * unreadable path is never mistaken for an absent one.
 */
export function whenMissing<T>(value: T): (error: unknown) => T {
  return (error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return value;
    throw error;
  };
}
