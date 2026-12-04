// Records the public Velocity accounts the reader tests decode, from Solana devnet, as
// test/fixtures/solana/devnet-accounts.ts. Read-only: getGenesisHash, getProgramAccounts, getAccountInfo.
// It loads no key, signs nothing and sends nothing. It refuses any cluster but devnet.
//
//   CGP_SOLANA=1 pnpm exec tsx scripts/record-velocity.ts > test/fixtures/solana/devnet-accounts.ts
//
// Only protocol-owned accounts are recorded (perp markets, spot markets, their oracle accounts and the address
// of the state account). No user account is written to the repo.
import { requireSolana } from '../src/chain/solana/flag.js';
import { requireDevnet } from '../src/chain/solana/network.js';
import { httpRpc, type AccountInfo } from '../src/chain/solana/rpc.js';
import { VELOCITY_PROGRAM_ID } from '../src/chain/solana/velocity-ix.js';
import { ACCOUNT, accountDiscriminator, decodePerpMarket } from '../src/chain/solana/velocity-reader.js';

const rpc = httpRpc(process.env['SOLANA_RPC_URL'] ?? 'https://api.devnet.solana.com');

const byKind = (kind: { readonly name: string; readonly size: number }) =>
  rpc.getProgramAccounts(VELOCITY_PROGRAM_ID, [
    { dataSize: kind.size },
    { memcmp: { offset: 0, bytes: accountDiscriminator(kind.name) } },
  ]);

function entry(kind: string, address: string, account: AccountInfo): string {
  const hex = Buffer.from(account.data).toString('hex');
  const lines = (hex.match(/.{1,100}/g) ?? []).map((l) => `      '${l}',`).join('\n');
  return `  {\n    kind: '${kind}',\n    address: '${address}',\n    data: [\n${lines}\n    ].join(''),\n  },\n`;
}

async function main(): Promise<void> {
  requireSolana(process.env);
  await requireDevnet(rpc);
  const [state] = await byKind(ACCOUNT.state);
  if (state === undefined) throw new Error('no state account found');
  const perp = (await byKind(ACCOUNT.perpMarket)).sort((a, b) => a.address.localeCompare(b.address));
  const spot = (await byKind(ACCOUNT.spotMarket)).sort((a, b) => a.address.localeCompare(b.address));
  const oracleAddresses = [
    ...new Set(perp.map((p) => decodePerpMarket(p.account.data, p.address).oracle)),
  ].sort();
  const oracles = await rpc.getAccounts(oracleAddresses);
  const day = new Date().toISOString().slice(0, 10);
  let out = `// Public Velocity accounts as read from Solana devnet on ${day} (read-only RPC, no key), in hex.
// Protocol-owned accounts only: the perp markets, the spot markets and the oracle accounts.
// No user account is recorded here; tests build one by hand. Regenerate with scripts/record-velocity.ts.
// The reader tests decode these bytes, so a layout the decoder gets wrong fails against real data.

export interface RecordedAccount {
  readonly kind: 'PerpMarket' | 'SpotMarket' | 'Oracle';
  readonly address: string;
  /** Account data, hex. */
  readonly data: string;
}

/** The Velocity state account on devnet (address only; its fields are not read). */
export const DEVNET_STATE_ADDRESS = '${state.address}';
/** When the accounts were read, unix seconds. */
export const RECORDED_AT = ${String(Math.floor(Date.now() / 1000))};

export const DEVNET_ACCOUNTS: readonly RecordedAccount[] = [
`;
  oracleAddresses.forEach((address, i) => {
    const account = oracles[i];
    if (account !== undefined) out += entry('Oracle', address, account);
  });
  for (const p of perp) out += entry('PerpMarket', p.address, p.account);
  for (const s of spot) out += entry('SpotMarket', s.address, s.account);
  process.stdout.write(`${out}];\n`);
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
