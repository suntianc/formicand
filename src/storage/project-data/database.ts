/** A value a statement binds: text, numbers, booleans and null. */
export type SqlParameter = string | number | boolean | null;

/** What business SQL runs on: one open transaction, with `?` for each bound value. */
export interface SqlTransaction {
  query<T>(sql: string, params?: readonly SqlParameter[]): Promise<T[]>;
  execute(sql: string, params?: readonly SqlParameter[]): Promise<number>;
}

export function storedBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}
