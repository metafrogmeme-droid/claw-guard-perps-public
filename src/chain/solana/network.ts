// Devnet only. The Velocity program has the same address on devnet and mainnet, so the program id proves
// nothing about where a transaction would land. The genesis hash the RPC node answers with is the one fact
// that tells the clusters apart, and it is checked before any transaction is built. The RPC URL is never used
// as evidence: a URL with "devnet" in it can point anywhere.

export const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const TESTNET_GENESIS_HASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';

/** Clusters refused by name, so the error says where the node really is. */
const REFUSED: ReadonlyMap<string, string> = new Map([
  [MAINNET_GENESIS_HASH, 'Solana mainnet-beta'],
  [TESTNET_GENESIS_HASH, 'Solana testnet'],
]);

export class SolanaNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SolanaNetworkError';
  }
}

/** Throws unless `hash` is exactly the devnet genesis hash. Anything else, known or not, is refused. */
export function assertDevnetGenesis(hash: unknown): void {
  if (hash === DEVNET_GENESIS_HASH) return;
  const named = typeof hash === 'string' ? REFUSED.get(hash) : undefined;
  if (named !== undefined) {
    throw new SolanaNetworkError(
      `The RPC node is on ${named} (genesis ${String(hash)}). This tool runs on Solana devnet only. Refusing to run.`,
    );
  }
  const shown = typeof hash === 'string' && hash !== '' ? hash.slice(0, 64) : 'no answer';
  throw new SolanaNetworkError(
    `The RPC node is not on Solana devnet (genesis ${shown}, expected ${DEVNET_GENESIS_HASH}). Refusing to run.`,
  );
}

/** Ask the node for its genesis hash and refuse anything but devnet. */
export async function requireDevnet(rpc: { getGenesisHash(): Promise<string> }): Promise<void> {
  assertDevnetGenesis(await rpc.getGenesisHash());
}
