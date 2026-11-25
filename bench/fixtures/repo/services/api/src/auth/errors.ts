export type AuthErrorCode =
  | 'malformed'
  | 'bad_algorithm'
  | 'bad_signature'
  | 'expired'
  | 'not_yet_valid'
  | 'bad_issuer'
  | 'bad_audience'
  | 'weak_secret'
  | 'invalid_credentials'
  | 'locked'
  | 'session_expired';

/** Errors the auth layer throws. `status` is what the HTTP layer answers with. */
export class AuthError extends Error {
  readonly status: number;

  constructor(
    readonly code: AuthErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AuthError';
    this.status = code === 'locked' ? 423 : code === 'weak_secret' ? 500 : 401;
  }

  toJSON(): { error: AuthErrorCode; message: string } {
    return { error: this.code, message: this.message };
  }
}

export const isAuthError = (value: unknown): value is AuthError => value instanceof AuthError;
