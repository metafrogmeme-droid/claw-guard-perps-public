// The message for one Velocity order instruction: state, user (writable), the delegate as authority and fee
// payer, then the read-only accounts the program loads (oracles, spot markets, perp markets). Legacy format, no
// lookup table, no compute budget instruction.
import { encodeLegacyMessage } from './message.js';

export interface BuildInput {
  /** The delegate: fee payer, only signer and the instruction's authority. */
  readonly payer: string;
  readonly programId: string;
  readonly state: string;
  readonly user: string;
  /** Read-only accounts after the three fixed ones, in order. */
  readonly remaining: readonly string[];
  readonly recentBlockhash: string;
  /** Instruction data (src/chain/solana/velocity-ix.ts). */
  readonly data: Uint8Array;
}

export type MessageBuilder = (input: BuildInput) => Uint8Array;

export const buildOrderMessage: MessageBuilder = (i) =>
  encodeLegacyMessage({
    payer: i.payer,
    recentBlockhash: i.recentBlockhash,
    instructions: [
      {
        programId: i.programId,
        accounts: [
          { pubkey: i.state, signer: false, writable: false },
          { pubkey: i.user, signer: false, writable: true },
          { pubkey: i.payer, signer: true, writable: true },
          ...i.remaining.map((pubkey) => ({ pubkey, signer: false, writable: false })),
        ],
        data: i.data,
      },
    ],
  });
