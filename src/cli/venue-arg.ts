// The --venue option. dreamDEX is the default and the only venue anyone sees while CGP_SOLANA is off: the
// Solana venues are refused with the plain flag message and left out of the usage text.
import { requireSolana, solanaEnabled, type Env } from '../chain/solana/flag.js';

export const SOLANA_VENUES = ['velocity-devnet', 'solana-sim'] as const;
export type SolanaVenueName = (typeof SOLANA_VENUES)[number];
export type VenueName = 'dreamdex' | SolanaVenueName;

/** Commands wired for each Solana venue in v1. Every other command refuses it. */
const WIRED: Readonly<Record<SolanaVenueName, readonly string[]>> = {
  'velocity-devnet': ['doctor', 'demo'],
  'solana-sim': ['demo'],
};

const isSolanaVenue = (v: string): v is SolanaVenueName => (SOLANA_VENUES as readonly string[]).includes(v);

/** The venue a command runs on. A Solana venue needs the flag; an unknown name is an error. */
export function resolveVenueArg(value: string | undefined, env: Env): VenueName {
  if (value === undefined || value === 'dreamdex') return 'dreamdex';
  if (isSolanaVenue(value)) {
    requireSolana(env);
    return value;
  }
  throw new Error(
    solanaEnabled(env)
      ? `unknown venue ${value}; use dreamdex, ${SOLANA_VENUES.join(' or ')}`
      : `unknown venue ${value}; use dreamdex`,
  );
}

export function venueAllowedFor(command: string, venue: VenueName): boolean {
  return venue === 'dreamdex' || WIRED[venue].includes(command);
}

/** The usage line, with the Solana venues added only while the flag is on. */
export function usageWithVenues(usage: string, env: Env): string {
  if (!solanaEnabled(env)) return usage;
  return `${usage} [--venue velocity-devnet (doctor, demo; Solana devnet)] [--venue solana-sim (demo --sim)]`;
}
