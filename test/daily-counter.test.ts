// The daily notional counter: an append-only file per UTC day, with the guard file as a second copy.
// Everything here is in-process: a temp directory for runs/, the simulated venue, no network.
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { runSession } from '../src/cli/session.js';
import { Engine } from '../src/engine/engine.js';
import { utcDay } from '../src/gate/gate.js';
import { SESSION_POLICY, parsePolicy, policyHash } from '../src/gate/policy.js';
import type { OrderIntent } from '../src/gate/types.js';
import { usd } from '../src/gate/units.js';
import {
  appendDay,
  createDay,
  dayDirOf,
  dayFile,
  laterDays,
  parseDay,
  readDay,
} from '../src/guard/daylog.js';
import { GuardStore, type OpeningLedger } from '../src/guard/state.js';
import { Journal, readJournal } from '../src/receipts/journal.js';
import { timedVenue } from '../src/runtime/timeout.js';
import { SimVenue, simMarkets } from '../src/venue/index.js';
import type { PlaceResult, Venue } from '../src/venue/types.js';
import { NOW } from './fixtures.js';

// anvil test key 0 (public, allowlisted in .gitleaks.toml)
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const policy = parsePolicy(SESSION_POLICY);
const CAP = usd('400');
const DAY = utcDay(NOW);
const id = (byte: string): string => `0x${byte.repeat(32)}`;

interface Host {
  readonly root: string;
  readonly file: string;
  readonly days: string;
  readonly today: string;
  readonly store: GuardStore;
}

async function host(at = NOW): Promise<Host> {
  const root = await mkdtemp(join(tmpdir(), 'cgp-day-'));
  const file = join(root, 'guard-state.json');
  await GuardStore.init(file, root, at);
  const days = dayDirOf(file);
  return { root, file, days, today: dayFile(days, utcDay(at)), store: new GuardStore(file, root) };
}

const lines = async (path: string): Promise<Record<string, unknown>[]> =>
  (await readFile(path, 'utf8'))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const ops = async (path: string): Promise<unknown[]> => (await lines(path)).map((l) => l['op']);

/** The simulated venue with `place` replaced, and a count of how often it was called. */
function withPlace(sim: SimVenue, place?: Venue['place']): { venue: Venue; places: () => number } {
  let n = 0;
  return {
    venue: {
      mode: sim.mode,
      account: sim.account,
      sender: sim.sender,
      snapshot: (names) => sim.snapshot(names),
      sizing: (m, i) => sim.sizing(m, i),
      place: (m, i) => {
        n += 1;
        return place === undefined ? sim.place(m, i) : place(m, i);
      },
      cancel: (m, o) => sim.cancel(m, o),
      close: () => sim.close(),
    },
    places: () => n,
  };
}

async function engineOn(h: Host, name: string, ledger: OpeningLedger, place?: Venue['place']) {
  const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
  const v = withPlace(sim, place);
  const journal = await Journal.open(join(h.root, `${name}.jsonl`), signer, policyHash(policy));
  const engine = new Engine({ venue: v.venue, policy, journal, now: () => NOW, ledger });
  const btc = sim.market('BTC-PERP');
  const open = (ticks: bigint): OrderIntent => ({
    market: 'BTC-PERP',
    side: 'long',
    orderType: 'post_only',
    price: btc.markPrice - btc.tickSize * ticks,
    quantity: btc.minQuantity,
    reduceOnly: false,
    agent: 'test',
  });
  return { engine, journal, sim, places: v.places, open };
}

describe('day file format', () => {
  const head = `{"v":1,"day":"${DAY}","op":"open","at":${String(NOW)}}\n`;
  const rec = (o: Record<string, unknown>): string =>
    `${JSON.stringify({ v: 1, day: DAY, at: NOW, ...o })}\n`;

  it('names the directory after the guard file and the file after the UTC day', () => {
    expect(dayDirOf(join('runs', 'guard-state.json'))).toBe(join('runs', 'guard-state.days'));
    expect(dayFile(join('runs', 'guard-state.days'), '2026-11-19')).toBe(
      join('runs', 'guard-state.days', '2026-11-19.ndjson'),
    );
  });

  it('adds carry and reserves, subtracts a released reserve, and lets a released id be reserved again', () => {
    const text =
      head +
      rec({ op: 'carry', amount: '5' }) +
      rec({ op: 'reserve', id: id('aa'), amount: '100' }) +
      rec({ op: 'reserve', id: id('bb'), amount: '30' }) +
      rec({ op: 'release', id: id('aa'), at: NOW + 86_400 }) +
      rec({ op: 'reserve', id: id('aa'), amount: '7' });
    const s = parseDay(text, DAY);
    expect(s.total).toBe(42n);
    expect([...s.open.keys()].sort()).toEqual([id('aa'), id('bb')]);
    expect(parseDay(head, DAY).total).toBe(0n);
  });

  it('refuses a file with any line that is not one of the four records', () => {
    const cases: [string, RegExp][] = [
      ['', /complete line/],
      [head.slice(0, -1), /complete line/],
      [`${head}not json\n`, /not a JSON object/],
      [`${head}[]\n`, /not a JSON object/],
      [`${head}null\n`, /not a JSON object/],
      [head + rec({ v: 2, op: 'reserve', id: id('aa'), amount: '1' }), /version/],
      [head + rec({ day: '2026-01-01', op: 'reserve', id: id('aa'), amount: '1' }), /another day/],
      [head + rec({ op: 'reserve', id: id('aa'), amount: '1', at: -1 }), /unix second/],
      [head + rec({ op: 'reserve', id: id('aa'), amount: '1', at: '5' }), /unix second/],
      [rec({ op: 'reserve', id: id('aa'), amount: '1' }), /open must be the first/],
      [head + head, /open must be the first/],
      [head + rec({ op: 'reserve', id: id('aa'), amount: '1', at: NOW + 86_400 }), /inside the day/],
      [
        head + rec({ op: 'reserve', id: id('aa'), amount: '1' }) + rec({ op: 'carry', amount: '1' }),
        /second line/,
      ],
      [head + rec({ op: 'carry', amount: '-1' }), /amount is not decimal/],
      [head + rec({ op: 'reserve', id: 'nope', amount: '1' }), /id is not hex/],
      [head + rec({ op: 'reserve', id: id('aa'), amount: 1 }), /amount is not decimal/],
      [
        head +
          rec({ op: 'reserve', id: id('aa'), amount: '1' }) +
          rec({ op: 'reserve', id: id('aa'), amount: '1' }),
        /reserved twice/,
      ],
      [head + rec({ op: 'release', id: 7 }), /id is not hex/],
      [head + rec({ op: 'release', id: id('aa') }), /without an open reserve/],
      [head + rec({ op: 'zero' }), /unknown op/],
    ];
    for (const [text, why] of cases) expect(() => parseDay(text, DAY), text).toThrow(why);
  });

  it('creates a day file once, appends only to an existing one, and lists later days', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'cgp-day-')), 'days');
    expect(await readDay(dir, DAY)).toBeUndefined();
    expect(await laterDays(dir, DAY)).toEqual([]);
    await expect(appendDay(dir, DAY, { op: 'release', id: id('aa'), at: NOW })).rejects.toMatchObject({
      code: 'unreadable',
    });
    await createDay(dir, DAY, NOW, 9n);
    await expect(createDay(dir, DAY, NOW)).rejects.toThrow(/already exists/);
    expect((await readDay(dir, DAY))?.total).toBe(9n);
    await writeFile(join(dir, '2099-01-01.ndjson'), '', 'utf8');
    await writeFile(join(dir, '2000-01-01.ndjson'), '', 'utf8');
    await writeFile(join(dir, 'notes.txt'), '', 'utf8');
    expect(await laterDays(dir, DAY)).toEqual(['2099-01-01']);
    await mkdir(dayFile(dir, '2026-01-02'));
    await expect(readDay(dir, '2026-01-02')).rejects.toMatchObject({ code: 'unreadable' });
    await expect(laterDays(dayFile(dir, DAY), DAY)).rejects.toMatchObject({ code: 'unreadable' });
    await expect(createDay(dayFile(dir, DAY), DAY, NOW)).rejects.toMatchObject({ code: 'unreadable' });
  });
});

describe('daily counter on disk', () => {
  it('reloads the day in a new store and in a new engine before any order', async () => {
    const h = await host();
    expect(await h.store.reserve(id('11'), usd('100'), NOW, CAP)).toEqual({ ok: true, used: usd('100') });
    expect(await ops(h.today)).toEqual(['open', 'reserve']);

    // a new process: nothing in memory, only the files
    const again = new GuardStore(h.file, h.root);
    expect((await again.view(NOW)).used).toBe(usd('100'));
    const e = await engineOn(h, 'boot', again);
    expect(e.engine.memory.dailyNotional).toBe(0n);
    expect(await e.engine.syncLedger()).toBeUndefined();
    expect(e.engine.memory.dailyNotional).toBe(usd('100'));
    expect(e.engine.memory.day).toBe(DAY);

    // and the cap counts what the earlier process reserved
    expect(await again.reserve(id('22'), usd('301'), NOW, CAP)).toEqual({
      ok: false,
      reason: 'daily notional cap',
    });
    expect(await again.reserve(id('22'), usd('300'), NOW, CAP)).toEqual({ ok: true, used: usd('400') });
  });

  it('keeps a recorded reserve when the guard file is rewritten or deleted', async () => {
    const h = await host();
    await h.store.reserve(id('11'), usd('100'), NOW, CAP);
    const before = await readFile(h.today, 'utf8');

    // rewrite the copy in the guard file to zero
    await writeFile(
      h.file,
      `${JSON.stringify({ version: 1, day: DAY, used: '0', pending: {}, stop: { on: false } })}\n`,
      'utf8',
    );
    expect((await h.store.view(NOW)).used).toBe(usd('100'));
    expect((await h.store.reserve(id('22'), usd('301'), NOW, CAP)).ok).toBe(false);
    expect(await h.store.reserve(id('22'), usd('50'), NOW, CAP)).toEqual({ ok: true, used: usd('150') });
    // the day file only grew
    expect((await readFile(h.today, 'utf8')).startsWith(before)).toBe(true);

    // delete the guard file and run init again: the day is not zeroed
    await rm(h.file);
    await expect(h.store.view(NOW)).rejects.toMatchObject({ code: 'missing' });
    const made = await GuardStore.init(h.file, h.root, NOW);
    expect(made).toEqual({ createdFile: true, createdDay: false, createdPause: false, counted: usd('150') });
    expect((await h.store.view(NOW)).used).toBe(usd('150'));
    expect((await readFile(h.today, 'utf8')).startsWith(before)).toBe(true);
  });

  it('counts the larger of the two copies, so a truncated day file cannot hide what the guard file counted', async () => {
    const h = await host();
    await h.store.reserve(id('11'), usd('100'), NOW, CAP);
    const first = (await readFile(h.today, 'utf8')).split('\n')[0] ?? '';
    await writeFile(h.today, `${first}\n`, 'utf8');
    expect((await h.store.view(NOW)).used).toBe(usd('100'));
  });

  it('blocks an opening when the day file is missing, unparsable, torn, or not a file', async () => {
    const refusals: [string, (h: Host) => Promise<void>, string][] = [
      ['missing', (h) => rm(h.today), 'missing'],
      [
        'garbage line',
        async (h) => writeFile(h.today, `${await readFile(h.today, 'utf8')}garbage\n`),
        'corrupt',
      ],
      [
        'torn last line',
        async (h) => writeFile(h.today, `${await readFile(h.today, 'utf8')}{"v":1,"day":"${DAY}","op":"res`),
        'corrupt',
      ],
      [
        'a directory in its place',
        async (h) => {
          await rm(h.today);
          await mkdir(h.today);
        },
        'unreadable',
      ],
    ];
    for (const [label, damage, code] of refusals) {
      const h = await host();
      await h.store.reserve(id('11'), usd('10'), NOW, CAP);
      await damage(h);
      await expect(h.store.view(NOW), label).rejects.toMatchObject({ code });
      await expect(h.store.reserve(id('22'), usd('10'), NOW, CAP), label).rejects.toMatchObject({ code });
      const e = await engineOn(h, 'blocked', h.store);
      expect(await e.engine.syncLedger(), label).toBeDefined();
      const r = await e.engine.submit(e.open(1n));
      expect(r.refused, label).toBeDefined();
      expect(r.execution?.result.ok, label).toBe(false);
      expect(e.places(), label).toBe(0);
    }
  });

  it('starts a new file at 00:00:00 UTC and does not apply the day before', async () => {
    const midnight = (Math.floor(NOW / 86_400) + 1) * 86_400;
    const last = midnight - 1;
    const h = await host(last);
    expect(utcDay(last)).not.toBe(utcDay(midnight));
    await h.store.reserve(id('11'), usd('390'), last, CAP);
    expect((await h.store.view(last)).used).toBe(usd('390'));
    const yesterday = await readFile(h.today, 'utf8');

    // one second later it is a new UTC day: nothing counted yet, and no file until the first reserve
    const view = await h.store.view(midnight);
    expect(view.day).toBe(utcDay(midnight));
    expect(view.used).toBe(0n);
    expect(await readdir(h.days)).toEqual([`${utcDay(last)}.ndjson`]);
    expect(await h.store.reserve(id('22'), usd('390'), midnight, CAP)).toEqual({
      ok: true,
      used: usd('390'),
    });
    expect((await readdir(h.days)).sort()).toEqual([`${utcDay(last)}.ndjson`, `${utcDay(midnight)}.ndjson`]);
    expect(await ops(dayFile(h.days, utcDay(midnight)))).toEqual(['open', 'reserve']);
    expect(await readFile(h.today, 'utf8')).toBe(yesterday);

    // a release that arrives after midnight for yesterday's order does not touch the new day
    await h.store.release(id('11'), midnight);
    expect((await h.store.view(midnight)).used).toBe(usd('390'));
    expect(await readFile(h.today, 'utf8')).toBe(yesterday);

    // going back is refused: the guard file and a day file are dated after that clock
    await expect(h.store.view(last)).rejects.toMatchObject({ code: 'future-day' });
  });

  it('refuses a day file dated after the process clock', async () => {
    const h = await host();
    await createDay(h.days, '2099-01-01', NOW);
    await expect(h.store.view(NOW)).rejects.toMatchObject({ code: 'future-day' });
    await expect(h.store.reserve(id('11'), usd('1'), NOW, CAP)).rejects.toMatchObject({ code: 'future-day' });
    const fresh = join(h.root, 'fresh.json');
    await createDay(dayDirOf(fresh), '2099-01-01', NOW);
    await expect(GuardStore.init(fresh, h.root, NOW)).rejects.toMatchObject({ code: 'future-day' });
  });

  it('does not add the same receipt id twice, in one store or across two', async () => {
    const h = await host();
    await h.store.reserve(id('11'), usd('100'), NOW, CAP);
    expect(await h.store.reserve(id('11'), usd('100'), NOW, CAP)).toEqual({ ok: true, used: usd('100') });
    const other = new GuardStore(h.file, h.root);
    expect(await other.reserve(id('11'), usd('100'), NOW, CAP)).toEqual({ ok: true, used: usd('100') });
    expect(await ops(h.today)).toEqual(['open', 'reserve']);
    // also when only the guard file still knows the id
    await rm(h.today);
    await GuardStore.init(h.file, h.root, NOW);
    expect(await ops(h.today)).toEqual(['open', 'carry']);
    expect(await h.store.reserve(id('11'), usd('100'), NOW, CAP)).toEqual({ ok: true, used: usd('100') });
    expect(await ops(h.today)).toEqual(['open', 'carry']);
  });

  it('does not let two processes both pass the cap', async () => {
    const h = await host();
    const a = new GuardStore(h.file, h.root);
    const b = new GuardStore(h.file, h.root);
    const [left, right] = await Promise.all([
      a.reserve(id('a1'), usd('300'), NOW, CAP),
      b.reserve(id('b2'), usd('300'), NOW, CAP),
    ]);
    expect([left, right].filter((r) => r.ok)).toHaveLength(1);
    expect((await h.store.view(NOW)).used).toBe(usd('300'));
    expect(await ops(h.today)).toEqual(['open', 'reserve']);
  });

  it('releases once, only an open reserve, and refuses to release against a bad record', async () => {
    const h = await host();
    await h.store.reserve(id('11'), usd('100'), NOW, CAP);
    await h.store.reserve(id('22'), usd('50'), NOW, CAP);
    await h.store.release(id('11'), NOW);
    await h.store.release(id('11'), NOW);
    await h.store.release(id('99'), NOW);
    expect(await ops(h.today)).toEqual(['open', 'reserve', 'reserve', 'release']);
    expect((await h.store.view(NOW)).used).toBe(usd('50'));

    // the guard file lost the pending entry (a crash between the two writes): the day file still releases
    const raw = JSON.parse(await readFile(h.file, 'utf8')) as Record<string, unknown>;
    await writeFile(h.file, `${JSON.stringify({ ...raw, used: '0', pending: {} })}\n`, 'utf8');
    await h.store.release(id('22'), NOW);
    expect(await ops(h.today)).toEqual(['open', 'reserve', 'reserve', 'release', 'release']);
    expect((await h.store.view(NOW)).used).toBe(0n);

    await h.store.reserve(id('33'), usd('10'), NOW, CAP);
    await writeFile(h.today, `${await readFile(h.today, 'utf8')}garbage\n`, 'utf8');
    await expect(h.store.release(id('33'), NOW)).rejects.toMatchObject({ code: 'corrupt' });
  });
});

describe('guard-state init never lowers a count', () => {
  it('creates both pieces on a first install and refuses when both exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-day-'));
    const file = join(root, 'guard-state.json');
    expect(await GuardStore.init(file, root, NOW)).toEqual({
      createdFile: true,
      createdDay: true,
      createdPause: true,
      counted: 0n,
    });
    expect(await ops(dayFile(dayDirOf(file), DAY))).toEqual(['open']);
    await expect(GuardStore.init(file, root, NOW)).rejects.toThrow(/already exists/);
  });

  it('carries the guard file count into a day file that is absent (upgrade, or a deleted day file)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-day-'));
    const file = join(root, 'guard-state.json');
    // the file as the previous version wrote it: counted today, no day file yet
    await writeFile(
      file,
      `${JSON.stringify({ version: 1, day: DAY, used: usd('120').toString(), pending: {}, stop: { on: false } })}\n`,
      'utf8',
    );
    const store = new GuardStore(file, root);
    await expect(store.view(NOW)).rejects.toMatchObject({ code: 'missing' });
    expect(await GuardStore.init(file, root, NOW)).toEqual({
      createdFile: false,
      createdDay: true,
      createdPause: true,
      counted: usd('120'),
    });
    expect(await ops(dayFile(dayDirOf(file), DAY))).toEqual(['open', 'carry']);
    expect((await store.view(NOW)).used).toBe(usd('120'));
    expect((await store.reserve(id('11'), usd('281'), NOW, CAP)).ok).toBe(false);
  });

  it('adds only the day file when the guard file is from an earlier day', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-day-'));
    const file = join(root, 'guard-state.json');
    await GuardStore.init(file, root, NOW - 86_400);
    const store = new GuardStore(file, root);
    await store.reserve(id('11'), usd('100'), NOW - 86_400, CAP);
    expect(await GuardStore.init(file, root, NOW)).toEqual({
      createdFile: false,
      createdDay: true,
      createdPause: false,
      counted: 0n,
    });
    expect(await ops(dayFile(dayDirOf(file), DAY))).toEqual(['open']);
    expect((await store.view(NOW)).used).toBe(0n);
  });

  it('refuses a guard file dated after the clock, a corrupt guard file, and a corrupt day file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-day-'));
    const ahead = join(root, 'ahead.json');
    await GuardStore.init(ahead, root, NOW + 86_400);
    await rm(dayFile(dayDirOf(ahead), utcDay(NOW + 86_400)));
    await expect(GuardStore.init(ahead, root, NOW)).rejects.toMatchObject({ code: 'future-day' });

    const broken = join(root, 'broken.json');
    await writeFile(broken, '{', 'utf8');
    await expect(GuardStore.init(broken, root, NOW)).rejects.toMatchObject({ code: 'corrupt' });
    expect(await readFile(broken, 'utf8')).toBe('{');

    const day = join(root, 'day.json');
    await mkdir(dayDirOf(day));
    await writeFile(dayFile(dayDirOf(day), DAY), 'garbage\n', 'utf8');
    await expect(GuardStore.init(day, root, NOW)).rejects.toMatchObject({ code: 'corrupt' });
    expect(await readFile(dayFile(dayDirOf(day), DAY), 'utf8')).toBe('garbage\n');
  });
});

describe('engine and the daily counter', () => {
  it('does not give notional back on a cancel', async () => {
    const h = await host();
    const e = await engineOn(h, 'cancel', h.store);
    const r = await e.engine.submit(e.open(1n));
    expect(r.execution?.result.ok).toBe(true);
    const used = (await h.store.view(NOW)).used;
    expect(used > 0n).toBe(true);
    const resting = [...e.engine.tracked.values()];
    expect(resting).toHaveLength(1);
    for (const t of resting) await e.engine.cancel(t, 'test cancel');
    expect((await e.sim.snapshot(['BTC-PERP'])).orders).toHaveLength(0);
    expect((await h.store.view(NOW)).used).toBe(used);
    expect(await ops(h.today)).toEqual(['open', 'reserve']);
  });

  it('keeps an uncertain send counted: a throw, a hash, a marked result, a timeout', async () => {
    const outcomes: [string, Venue['place'], boolean][] = [
      ['throws', () => Promise.reject(new Error('socket hang up')), true],
      [
        'rejected with a transaction hash',
        () =>
          Promise.resolve({
            ok: false,
            filled: 0n,
            txHash: `0x${'ab'.repeat(32)}`,
            error: 'reverted on-chain',
          }),
        false,
      ],
      [
        'marked uncertain by the venue',
        () => Promise.resolve({ ok: false, filled: 0n, error: 'request timed out', uncertain: true }),
        false,
      ],
    ];
    for (const [label, place, throws] of outcomes) {
      const h = await host();
      const e = await engineOn(h, 'uncertain', h.store, place);
      if (throws) await expect(e.engine.submit(e.open(1n)), label).rejects.toThrow(/socket/);
      else expect((await e.engine.submit(e.open(1n))).execution?.result.ok, label).toBe(false);
      expect(e.places(), label).toBe(1);
      expect((await h.store.view(NOW)).used > 0n, label).toBe(true);
      expect(await ops(h.today), label).toEqual(['open', 'reserve']);
    }

    // the time-bounded venue used by session and probes: a place that does not return in time
    const h = await host();
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const never = withPlace(sim, () => new Promise<PlaceResult>(() => undefined));
    const timed = timedVenue(never.venue, { readMs: 5_000, writeMs: 20 });
    const journal = await Journal.open(join(h.root, 'timed.jsonl'), signer, policyHash(policy));
    const engine = new Engine({ venue: timed, policy, journal, now: () => NOW, ledger: h.store });
    const btc = sim.market('BTC-PERP');
    const r = await engine.submit({
      market: 'BTC-PERP',
      side: 'long',
      orderType: 'post_only',
      price: btc.markPrice - btc.tickSize,
      quantity: btc.minQuantity,
      reduceOnly: false,
      agent: 'test',
    });
    expect(r.execution?.result).toMatchObject({ ok: false, uncertain: true });
    expect(r.execution?.result.error).toMatch(/may still land/);
    expect(r.execution?.receipt.data['uncertain']).toBe(true);
    expect((await h.store.view(NOW)).used > 0n).toBe(true);
    expect(await ops(h.today)).toEqual(['open', 'reserve']);
  });

  it('releases a rejection that has no hash and is not uncertain, once', async () => {
    const h = await host();
    const e = await engineOn(h, 'rejected', h.store, () =>
      Promise.resolve({
        ok: false,
        filled: 0n,
        errorName: 'PostOnlyWouldCross',
        error: 'sim: PostOnlyWouldCross',
      }),
    );
    const r = await e.engine.submit(e.open(1n));
    expect(r.execution?.result.ok).toBe(false);
    expect(r.refused).toBeUndefined();
    expect((await h.store.view(NOW)).used).toBe(0n);
    expect(await ops(h.today)).toEqual(['open', 'reserve', 'release']);
    expect(e.engine.memory.dailyNotional).toBe(0n);
  });

  it('still writes the execution receipt when the release fails, and the amount stays counted', async () => {
    const h = await host();
    let released = 0;
    const failing: OpeningLedger = {
      view: (now) => h.store.view(now),
      reserve: (i, n, now, cap) => h.store.reserve(i, n, now, cap),
      release: () => {
        released += 1;
        return Promise.reject(new Error('guard state lock is held; not taking it'));
      },
      trip: (reason, now) => h.store.trip(reason, now),
      pause: (ctx) => h.store.pause(ctx),
    };
    const e = await engineOn(h, 'release-fails', failing, () =>
      Promise.resolve({ ok: false, filled: 0n, error: 'rejected' }),
    );
    const r = await e.engine.submit(e.open(1n));
    expect(released).toBe(1);
    expect(r.execution?.result.ok).toBe(false);
    expect(r.execution?.receipt.data['releaseError']).toMatch(/lock is held/);
    expect(e.journal.receipts.at(-1)?.kind).toBe('execution');
    expect((await h.store.view(NOW)).used > 0n).toBe(true);
    expect(e.engine.memory.dailyNotional > 0n).toBe(true);
  });

  it('loads nothing and reports no error without a ledger', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cgp-day-'));
    const sim = new SimVenue(simMarkets(NOW), { collateral: usd('2000'), now: () => NOW });
    const journal = await Journal.open(join(root, 'none.jsonl'), signer, policyHash(policy));
    const engine = new Engine({ venue: sim, policy, journal, now: () => NOW });
    expect(await engine.syncLedger(NOW)).toBeUndefined();
    expect(engine.memory.dailyNotional).toBe(0n);
  });
});

describe('session and the daily counter', () => {
  async function session(ledger: OpeningLedger, root: string) {
    let clock = NOW;
    const venue = new SimVenue(simMarkets(NOW), { collateral: usd('40'), now: () => clock, seed: 7 });
    return runSession({
      venue,
      policy,
      ledger,
      journalPath: join(root, 'session.jsonl'),
      statusPath: join(root, 'status.json'),
      signer,
      now: () => clock,
      wait: (sec) => {
        clock += sec;
        venue.step(sec);
        return Promise.resolve();
      },
      log: () => undefined,
      approve: () => Promise.resolve(false),
      seconds: 180,
      cycleSec: 60,
      probeEvery: 0,
      quoteNotional: usd('10.5'),
      bandBps: 40,
      minGas: 0n,
    });
  }

  it('does not start when the counter cannot be read', async () => {
    const h = await host();
    await rm(h.today);
    await expect(session(h.store, h.root)).rejects.toThrow(/could not be read at start.*missing/);
  });

  it('counts session quotes into the day file', async () => {
    const h = await host();
    const r = await session(h.store, h.root);
    expect(r.flat).toBe(true);
    expect(r.counts.venueOk).toBeGreaterThan(0);
    // one reserve line per opening that reached the venue call; a verified reduce is sent and not counted
    const receipts = await readJournal(join(h.root, 'session.jsonl'));
    const notionalOf = new Map(receipts.map((x) => [x.hash as string, x.data['notional']]));
    const openings = receipts.filter(
      (x) =>
        x.kind === 'execution' &&
        x.data['action'] === 'place' &&
        notionalOf.get(String(x.data['decision'])) !== '0',
    ).length;
    expect(openings).toBeGreaterThan(0);
    expect((await ops(h.today)).filter((op) => op === 'reserve')).toHaveLength(openings);
    expect((await h.store.view(NOW + 180)).used > 0n).toBe(true);
  });
});
