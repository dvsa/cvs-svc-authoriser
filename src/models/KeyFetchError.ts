/**
 * Thrown when the signing keys could not be downloaded, or the download was unusable.
 * This is a fault on our side of the check rather than a problem with the caller's token, so it must not become a Deny policy.
 */
export class KeyFetchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "KeyFetchError";
  }
}
