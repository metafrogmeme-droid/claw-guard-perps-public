// CGP_SOLANA: off unless it is exactly "1" or "true". While off, every Solana path refuses with a plain message
// and the usage text does not mention Solana.
import { describe, expect, it } from 'vitest';

import { requireSolana, SOLANA_FLAG, SOLANA_OFF_MESSAGE, solanaEnabled } from '../src/chain/solana/flag.js';
import { resolveVenueArg, SOLANA_VENUES, usageWithVenues, venueAllowedFor } from '../src/cli/venue-arg.js';
import { SolanaSimVenue } from '../src/venue/solana-sim.js';
import { VelocityVenue } from '../src/venue/velocity.js';
import { NOW } from './fixtures.js';
import { ADDR, FixtureReader, FixtureSender } from './fixtures/solana/velocity.js';

const OFF: readonly (string | undefined)[] = [
  undefined,
  '',
  '0',
  'false',
  'yes',
  'on',
  'y',
  'TRUE',
  'True',
  ' 1',
  '1 ',
  '01',
  '2',
  'enabled',
  'null',
];

describe('flag', () => {
  it('is named CGP_SOLANA', () => {
    expect(SOLANA_FLAG).toBe('CGP_SOLANA');
  });

  it('is on only for exactly "1" or "true"', () => {
    expect(solanaEnabled({ CGP_SOLANA: '1' })).toBe(true);
    expect(solanaEnabled({ CGP_SOLANA: 'true' })).toBe(true);
  });

  it.each(OFF)('is off for %j', (value) => {
    expect(solanaEnabled(value === undefined ? {} : { CGP_SOLANA: value })).toBe(false);
  });

  it('refuses with one plain message while off', () => {
    expect(() => {
      requireSolana({});
    }).toThrow(SOLANA_OFF_MESSAGE);
    expect(SOLANA_OFF_MESSAGE).toBe(
      'Solana support is off. It is admin-only and devnet-only; set CGP_SOLANA=1 to turn it on.',
    );
    expect(() => {
      requireSolana({ CGP_SOLANA: 'true' });
    }).not.toThrow();
  });

  it('does not read another variable with a similar name', () => {
    expect(solanaEnabled({ CGP_SOLANA_ON: '1', cgp_solana: '1', SOLANA: '1' })).toBe(false);
  });
});

describe('every Solana path refuses while the flag is off', () => {
  it.each(OFF)('with CGP_SOLANA=%j', async (value) => {
    const env = value === undefined ? {} : { CGP_SOLANA: value };
    const reader = new FixtureReader();
    await expect(
      VelocityVenue.create({
        env,
        reader,
        sender: new FixtureSender(),
        userAccount: ADDR.user,
        now: () => NOW,
      }),
    ).rejects.toThrow(SOLANA_OFF_MESSAGE);
    expect(reader.calls).toEqual([]);
    expect(() => new SolanaSimVenue({ env, now: () => NOW })).toThrow(SOLANA_OFF_MESSAGE);
    for (const v of SOLANA_VENUES) {
      expect(() => resolveVenueArg(v, env)).toThrow(SOLANA_OFF_MESSAGE);
    }
  });
});

describe('--venue', () => {
  it('defaults to dreamdex, flag on or off', () => {
    expect(resolveVenueArg(undefined, {})).toBe('dreamdex');
    expect(resolveVenueArg('dreamdex', {})).toBe('dreamdex');
    expect(resolveVenueArg(undefined, { CGP_SOLANA: '1' })).toBe('dreamdex');
  });

  it('accepts the two Solana venues with the flag on', () => {
    expect(SOLANA_VENUES).toEqual(['velocity-devnet', 'solana-sim']);
    expect(resolveVenueArg('velocity-devnet', { CGP_SOLANA: '1' })).toBe('velocity-devnet');
    expect(resolveVenueArg('solana-sim', { CGP_SOLANA: 'true' })).toBe('solana-sim');
  });

  it('refuses an unknown venue without naming the hidden ones while the flag is off', () => {
    expect(() => resolveVenueArg('velocity-mainnet', { CGP_SOLANA: '1' })).toThrow(/velocity-devnet/);
    let off = '';
    try {
      resolveVenueArg('binance', {});
    } catch (e) {
      off = e instanceof Error ? e.message : String(e);
    }
    expect(off).toContain('binance');
    expect(off.toLowerCase()).not.toContain('solana');
    expect(off.toLowerCase()).not.toContain('velocity');
  });

  it('wires only doctor and demo for a Solana venue', () => {
    expect(venueAllowedFor('doctor', 'velocity-devnet')).toBe(true);
    expect(venueAllowedFor('demo', 'velocity-devnet')).toBe(true);
    expect(venueAllowedFor('demo', 'solana-sim')).toBe(true);
    expect(venueAllowedFor('doctor', 'solana-sim')).toBe(false);
    for (const cmd of [
      'session',
      'fill',
      'rest',
      'kill',
      'oneshot',
      'probes',
      'watch',
      'fund',
      'anchor',
      'stop',
      'rearm',
    ]) {
      expect(venueAllowedFor(cmd, 'velocity-devnet')).toBe(false);
      expect(venueAllowedFor(cmd, 'solana-sim')).toBe(false);
      expect(venueAllowedFor(cmd, 'dreamdex')).toBe(true);
    }
  });
});

describe('usage text', () => {
  const base = 'usage: claw-guard <doctor|demo --sim|demo --live>';

  it('is unchanged while the flag is off', () => {
    for (const value of OFF) {
      expect(usageWithVenues(base, value === undefined ? {} : { CGP_SOLANA: value })).toBe(base);
    }
  });

  it('adds the Solana venues with the flag on', () => {
    const on = usageWithVenues(base, { CGP_SOLANA: '1' });
    expect(on.startsWith(base)).toBe(true);
    expect(on).toContain('--venue velocity-devnet');
    expect(on).toContain('--venue solana-sim');
  });
});
