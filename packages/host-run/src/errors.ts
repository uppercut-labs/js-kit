/** `usage`: the request makes no sense. `host`: no host could take the run, or the connection was lost for good. */
export type HostRunErrorKind = 'usage' | 'host';

/** A run that did not start or could not be followed, as opposed to a command that failed. */
export class HostRunError extends Error {
  readonly kind: HostRunErrorKind;

  constructor(kind: HostRunErrorKind, message: string) {
    super(message);
    this.name = 'HostRunError';
    this.kind = kind;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
