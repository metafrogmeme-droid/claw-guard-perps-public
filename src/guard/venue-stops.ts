// Stop orders the venue holds for the account, watched from the host.
//
// Claw Guard does not place stop orders on the venue. An account can still have some, placed by the owner in
// the venue's own app, and the venue can drop one without closing the position it protected (the out-of-gas
// case referred to as C-001: a wall of minimum-size bids uses up the stop's prepaid gas and the stop is
// deleted). This module only compares two listings. What happens when a stop is missing is the engine's job
// (Engine.reconcileVenueStops): it turns the local stop on. Nothing here talks to a venue.
import { z } from 'zod';

import type { VenueStopOrder } from '../venue/types.js';

/**
 * Session rule 5 (`venueStops` in the session rules file). Off by default: a session then never lists the
 * venue's stop orders. See docs/SESSION_RULES.md.
 */
export const VenueStopsSchema = z
  .object({
    /** true = the session reconciles the venue's stop orders every cycle. */
    enabled: z.boolean().default(false),
    /** A stop must be missing on this many reconciles in a row, with its position open, before the stop trips. */
    confirmations: z.number().int().min(1).max(10).default(2),
  })
  .strict();

export type VenueStopsConfig = z.output<typeof VenueStopsSchema>;

export const DEFAULT_VENUE_STOPS: VenueStopsConfig = VenueStopsSchema.parse({});

export interface MissingStop {
  readonly stop: VenueStopOrder;
  /** The position that is still open without it, signed. */
  readonly position: bigint;
}

/**
 * Remembers the stops the venue listed on the last reconcile. A stop that was listed, is not listed now, and
 * whose position is still open on the side it protected is missing. A stop that is gone together with its
 * position did its job and is not. Each stop is reported once.
 *
 * `confirmations` is how many reconciles in a row a stop must be missing before it is reported. 1 reports on
 * the first reconcile after it disappeared. With 2 or more, one listing that leaves a stop out (a lagging or
 * partial answer) is not enough: a stop that is listed again, or whose position closed in between, is dropped
 * from the count.
 */
export class VenueStopWatch {
  private watched = new Map<string, { readonly stop: VenueStopOrder; readonly misses: number }>();

  constructor(private readonly confirmations = 1) {}

  reconcile(listed: readonly VenueStopOrder[], positions: Readonly<Record<string, bigint>>): MissingStop[] {
    const next = new Map(listed.map((s) => [s.id, { stop: s, misses: 0 }]));
    const missing: MissingStop[] = [];
    for (const [id, w] of this.watched) {
      if (next.has(id)) continue;
      const position = positions[w.stop.market] ?? 0n;
      const open = w.stop.protects === 'long' ? position > 0n : position < 0n;
      if (!open) continue;
      const misses = w.misses + 1;
      if (misses >= this.confirmations) missing.push({ stop: w.stop, position });
      else next.set(id, { stop: w.stop, misses });
    }
    this.watched = next;
    return missing;
  }
}
