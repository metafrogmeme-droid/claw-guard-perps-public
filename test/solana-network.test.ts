// Devnet only. The Velocity program id is the same on devnet and mainnet, so the genesis hash the RPC answers
// with is the only thing that tells the clusters apart. The URL proves nothing and is never looked at.
import { describe, expect, it } from 'vitest';

import {
  assertDevnetGenesis,
  DEVNET_GENESIS_HASH,
  MAINNET_GENESIS_HASH,
  requireDevnet,
  SolanaNetworkError,
} from '../src/chain/solana/network.js';
import { httpRpc } from '../src/chain/solana/rpc.js';
import { VELOCITY_PROGRAM_ID } from '../src/chain/solana/velocity-ix.js';
import { VelocityVenue } from '../src/venue/velocity.js';
import { NOW } from './fixtures.js';
import { ONE_SOL, USD } from './fixtures/solana/market.js';
import { ADDR, FixtureReader, FixtureSender, SOLANA_ON } from './fixtures/solana/velocity.js';
import { b58, key } from './fixtures/solana/wire.js';

describe('genesis hash', () => {
  it('pins the two hashes', () => {
    expect(DEVNET_GENESIS_HASH).toBe('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
    expect(MAINNET_GENESIS_HASH).toBe('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  });

  it('lets devnet through', () => {
    expect(() => {
      assertDevnetGenesis('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
    }).not.toThrow();
  });

  it('refuses mainnet by name', () => {
    expect(() => {
      assertDevnetGenesis('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
    }).toThrow(SolanaNetworkError);
    expect(() => {
      assertDevnetGenesis(MAINNET_GENESIS_HASH);
    }).toThrow(/mainnet/);
  });

  it.each([
    ['testnet', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'],
    ['a local validator', b58(key('localnet'))],
    ['an empty answer', ''],
    ['devnet in other letter case', 'etwtrabzayq6imfeykouru166vu2xqa1wcawoxpkrzbg'],
    ['devnet with a space', ' EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'],
    ['no answer', undefined],
    ['a number', 5],
  ])('refuses %s', (_name, hash) => {
    expect(() => {
      assertDevnetGenesis(hash);
    }).toThrow(/devnet/);
  });
});

/** A JSON-RPC endpoint that answers getGenesisHash with `genesis` and counts every other method. */
function endpoint(genesis: string) {
  const methods: string[] = [];
  const urls: string[] = [];
  const fetchFn = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      id: number;
      method: string;
    };
    methods.push(body.method);
    urls.push(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    return Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: genesis }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { methods, urls, fetchFn };
}

describe('the URL is ignored', () => {
  it('refuses a URL that says devnet when the node answers with the mainnet genesis hash', async () => {
    const e = endpoint(MAINNET_GENESIS_HASH);
    await expect(requireDevnet(httpRpc('https://api.devnet.solana.com', e.fetchFn))).rejects.toThrow(
      /mainnet/,
    );
    expect(e.methods).toEqual(['getGenesisHash']);
  });

  it('accepts any URL when the node answers with the devnet genesis hash', async () => {
    const e = endpoint(DEVNET_GENESIS_HASH);
    await expect(
      requireDevnet(httpRpc('https://rpc.example/mainnet-beta', e.fetchFn)),
    ).resolves.toBeUndefined();
    expect(e.urls).toEqual(['https://rpc.example/mainnet-beta']);
  });

  it('refuses an unknown cluster and a node that does not answer', async () => {
    await expect(
      requireDevnet(httpRpc('https://api.devnet.solana.com', endpoint(b58(key('x'))).fetchFn)),
    ).rejects.toThrow(/devnet/);
    const down = (): Promise<Response> => Promise.reject(new Error('connect refused'));
    await expect(requireDevnet(httpRpc('https://api.devnet.solana.com', down))).rejects.toThrow(
      /connect refused/,
    );
  });
});

describe('refused before any transaction is built', () => {
  it('the program id cannot tell the clusters apart', () => {
    expect(VELOCITY_PROGRAM_ID).toBe('vELoC1audYbSYVRXn1vPaV8Axoa9oU6BYmNGZZBDZ1P');
  });

  it.each([
    ['mainnet', MAINNET_GENESIS_HASH],
    ['an unknown cluster', b58(key('unknown-cluster'))],
  ])(
    'on %s the adapter never starts: no account read, no blockhash, no builder call',
    async (_name, genesis) => {
      const reader = new FixtureReader();
      reader.genesis = genesis;
      const sender = new FixtureSender();
      let built = 0;
      await expect(
        VelocityVenue.create({
          env: SOLANA_ON,
          reader,
          sender,
          userAccount: ADDR.user,
          now: () => NOW,
          build: () => {
            built += 1;
            return new Uint8Array();
          },
        }),
      ).rejects.toThrow(SolanaNetworkError);
      expect(reader.calls).toEqual(['genesisHash']);
      expect(sender.blockhashCalls).toBe(0);
      expect(sender.sent).toEqual([]);
      expect(built).toBe(0);
    },
  );

  it('a node that switches cluster after start is caught before the next transaction is built', async () => {
    const reader = new FixtureReader();
    const sender = new FixtureSender();
    let built = 0;
    const venue = await VelocityVenue.create({
      env: SOLANA_ON,
      reader,
      sender,
      userAccount: ADDR.user,
      now: () => NOW,
      build: () => {
        built += 1;
        return new Uint8Array();
      },
    });
    const market = (await venue.snapshot(['SOL-PERP'])).markets['SOL-PERP'];
    if (market === undefined) throw new Error('no market');
    reader.genesis = MAINNET_GENESIS_HASH;
    const r = await venue.place(market, {
      market: 'SOL-PERP',
      side: 'long',
      orderType: 'post_only',
      price: 99n * USD,
      quantity: ONE_SOL / 10n,
      reduceOnly: false,
      agent: 'test',
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/mainnet/);
    expect(built).toBe(0);
    expect(sender.blockhashCalls).toBe(0);
    expect(sender.sent).toEqual([]);
  });
});
