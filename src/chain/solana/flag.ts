// The Solana feature flag. Admin-only and off by default: every Solana entry point calls requireSolana first.
// The environment is passed in; nothing here reads process.env.

export const SOLANA_FLAG = 'CGP_SOLANA';

export const SOLANA_OFF_MESSAGE =
  'Solana support is off. It is admin-only and devnet-only; set CGP_SOLANA=1 to turn it on.';

export type Env = Readonly<Record<string, string | undefined>>;

/** On only for exactly "1" or "true". Unset, "yes", "on", "TRUE", " 1" and everything else are off. */
export function solanaEnabled(env: Env): boolean {
  const value = env[SOLANA_FLAG];
  return value === '1' || value === 'true';
}

export class SolanaDisabledError extends Error {
  constructor() {
    super(SOLANA_OFF_MESSAGE);
    this.name = 'SolanaDisabledError';
  }
}

export function requireSolana(env: Env): void {
  if (!solanaEnabled(env)) throw new SolanaDisabledError();
}
