// Append-only JSONL journal of receipts. One receipt per line; the file is the audit trail.
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Hex, LocalAccount } from 'viem';

import { signReceipt, verifyChain, type Receipt, type ReceiptKind } from './receipt.js';

export function parseJournal(text: string): Receipt[] {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l, i) => {
      try {
        return JSON.parse(l) as Receipt;
      } catch {
        throw new Error(`journal line ${String(i + 1)} is not JSON`);
      }
    });
}

export async function readJournal(path: string): Promise<Receipt[]> {
  try {
    return parseJournal(await readFile(path, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/**
 * Every journal (`*.jsonl`) in a directory whose chain verifies, one receipt array per file. A file that cannot
 * be read, parsed or verified is left out: a reader that uses these as evidence must not trust a broken chain.
 * A missing directory is an empty list.
 */
export async function readJournalDir(dir: string): Promise<Receipt[][]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: Receipt[][] = [];
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    try {
      const receipts = await readJournal(join(dir, name));
      if ((await verifyChain(receipts)).ok) out.push(receipts);
    } catch {
      // unreadable or not JSON: not evidence
    }
  }
  return out;
}

export class Journal {
  private head: Receipt | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly path: string,
    private readonly signer: LocalAccount,
    private readonly policyHash: Hex,
    readonly receipts: Receipt[],
  ) {
    this.head = receipts.at(-1);
  }

  static async open(path: string, signer: LocalAccount, policyHash: Hex): Promise<Journal> {
    await mkdir(dirname(path), { recursive: true });
    return new Journal(path, signer, policyHash, await readJournal(path));
  }

  /** Sign and append one receipt. Calls are serialized so the chain never forks. */
  append(kind: ReceiptKind, data: Readonly<Record<string, unknown>>, ts: number): Promise<Receipt> {
    const next = this.queue.then(async () => {
      const r = await signReceipt(this.signer, this.head, { ts, kind, policyHash: this.policyHash, data });
      await appendFile(this.path, `${JSON.stringify(r)}\n`, 'utf8');
      this.head = r;
      this.receipts.push(r);
      return r;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
