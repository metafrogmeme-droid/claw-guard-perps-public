// Vault account target: the account a dreamDEX bot key is linked to, and the caps that bind that account.
//
// The Vault link model is UNCONFIRMED. There has been no logged-in probe of how a strategy vault account (the
// new Vault System, https://app.testnet.dreamdex.io/vaults) links a bot key, and its developer docs are not
// published. This design follows the public Link a Bot rules only: a linked key can place, cancel and reduce
// orders for a wallet and cannot withdraw or transfer funds. See docs/VAULT_ACCOUNT.md.
import { z } from 'zod';

import { usd } from '../gate/units.js';

/**
 * Everything the bot key may do for a vault account. Withdraw, transfer, deposit and voucher claim are not in
 * the set, and nothing in this module can add them.
 */
export const VAULT_ACTIONS = ['place', 'cancel', 'reduce'] as const;
export type VaultAction = (typeof VAULT_ACTIONS)[number];

/** Untyped on purpose: an agent or a caller can hand over any string, and only the three actions pass. */
export function isVaultAction(action: unknown): action is VaultAction {
  return typeof action === 'string' && (VAULT_ACTIONS as readonly string[]).includes(action);
}

/** The only chain a vault config can name: Somnia Tokyo testnet. */
export const VAULT_CHAIN_ID = 50383;

const ZERO = '0x0000000000000000000000000000000000000000';

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'a 20-byte hex address')
  .refine((a) => a !== ZERO, 'the zero address is not an account')
  .transform((a) => a as `0x${string}`);

const usdString = z
  .string()
  .regex(/^\d+(\.\d{1,18})?$/, 'a USD amount like "25" or "12.5"')
  .transform((s) => usd(s));

export const VaultConfigSchema = z
  .object({
    version: z.literal(1),
    /** Tokyo testnet only. Any other chain id does not parse. */
    chainId: z.literal(VAULT_CHAIN_ID),
    /** The vault account the bot key is linked to: its margin backs the orders. Not the bot key. */
    vaultAccount: address,
    /** Optional: the bot key address expected as the sender. When set, any other sender is refused. */
    botKey: address.optional(),
    /** Caps scoped to this vault account. They apply on top of the policy caps, never instead of them. */
    caps: z
      .object({
        maxOrderNotionalUsd: usdString,
        maxPositionNotionalUsd: usdString,
        maxDailyNotionalUsd: usdString,
      })
      .strict(),
  })
  .strict()
  .refine((c) => c.botKey?.toLowerCase() !== c.vaultAccount.toLowerCase(), {
    message: 'botKey and vaultAccount must differ: a vault is traded by a linked key, not by itself',
    path: ['botKey'],
  });

export type VaultConfig = z.output<typeof VaultConfigSchema>;
export type VaultConfigInput = z.input<typeof VaultConfigSchema>;

export function parseVaultConfig(input: unknown): VaultConfig {
  return VaultConfigSchema.parse(input);
}

export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The account a live venue should trade for. No vault config: OWNER_ADDRESS as before (undefined = the key's own
 * account). A vault config: the vault account; an OWNER_ADDRESS naming another account is refused, because the
 * run would have two targets.
 */
export function vaultTarget(
  owner: `0x${string}` | undefined,
  vault: VaultConfig | undefined,
): `0x${string}` | undefined {
  if (vault === undefined) return owner;
  if (owner !== undefined && !sameAddress(owner, vault.vaultAccount)) {
    throw new Error(
      `OWNER_ADDRESS names ${owner} and the vault config names ${vault.vaultAccount}; set one target (leave OWNER_ADDRESS empty or equal to the vault account)`,
    );
  }
  return vault.vaultAccount;
}
