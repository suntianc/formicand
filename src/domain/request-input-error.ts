/** A business request the caller can correct before retrying. */
export class RequestInputError extends Error {
  readonly status = 400;
}
