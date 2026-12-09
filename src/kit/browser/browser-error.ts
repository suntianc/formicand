/** A browser tool failure the model can act on: what failed, and whether input already went out. */
export class BrowserUseError extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
    readonly dispatchStatus: "not_sent" | "sent" | "unknown" = "not_sent",
    readonly requiresObservation = false
  ) {
    super(message);
  }
}
