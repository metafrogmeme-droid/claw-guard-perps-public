// The CLI itself, as a child process: src/cli/main.ts run the way `pnpm cli` runs it, with a bare environment.
// While CGP_SOLANA is off, no output names a Solana venue and every Solana venue is refused with the one plain
// message. No network: each run here ends before a venue is opened, the child gets no key and no settings file,
// and it loads the repo's own test-setup/no-network.ts first.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { SOLANA_OFF_MESSAGE } from '../src/chain/solana/flag.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN = join(ROOT, 'src', 'cli', 'main.ts');
const NO_NETWORK = pathToFileURL(join(ROOT, 'test-setup', 'no-network.ts')).href;
/** Several child processes per test, each loading the whole CLI. */
const SLOW = 120_000;

interface Run {
  readonly code: number | string | null;
  readonly stdout: string;
  readonly stderr: string;
}

let home = '';
let emptyEnv = '';
let flagOnEnv = '';

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'cgp-cli-usage-'));
  emptyEnv = join(home, 'empty.env');
  flagOnEnv = join(home, 'flag-on.env');
  await writeFile(emptyEnv, '');
  await writeFile(flagOnEnv, 'CGP_SOLANA=1\n');
});

/** Run node with the TypeScript loader and the no-network setup, and nothing of this process's environment but PATH. */
function node(args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Run> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', '--import', NO_NETWORK, ...args],
      { cwd: ROOT, env: { PATH: process.env['PATH'] ?? '', HOME: home, ...env }, timeout: 60_000 },
      (error, stdout, stderr) => {
        done({ code: error === null ? 0 : (error.code ?? null), stdout, stderr });
      },
    );
  });
}

const cli = (args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Run> =>
  node([MAIN, ...args], env);

/** Everything the run printed, without the checkout path (a folder name is not CLI output). */
const printed = (r: Run): string => `${r.stdout}\n${r.stderr}`.replaceAll(ROOT, '<repo>');
const SOLANA_WORDS = /solana|velocity/i;

describe('the child process used here', () => {
  it('cannot reach the network: fetch is the one from test-setup/no-network.ts', async () => {
    const r = await node([
      '-e',
      "fetch('https://example.invalid/').then(() => console.log('fetched'), (e) => console.log(e.message))",
    ]);
    expect(r).toEqual({ code: 0, stdout: 'network is disabled in tests\n', stderr: '' });
  });
});

/** The usage text was printed, and it says nothing about Solana. */
function expectPlainUsage(r: Run): void {
  expect(r.code).toBe(0);
  expect(r.stdout.startsWith('usage: claw-guard <doctor|demo --sim|')).toBe(true);
  expect(r.stderr).toBe('');
  expect(printed(r)).not.toMatch(SOLANA_WORDS);
}

/** The one plain message, nothing else, and a failing exit code. */
function expectRefusedAsOff(r: Run): void {
  expect(r).toEqual({ code: 1, stdout: '', stderr: `${SOLANA_OFF_MESSAGE}\n` });
}

describe('CGP_SOLANA off: the CLI names no Solana venue and refuses each one', () => {
  it(
    'flag unset: the usage, --help, and both Solana venues',
    async () => {
      const [usage, dashHelp, doctor, simDemo] = await Promise.all([
        cli([]),
        cli(['--help']),
        cli(['doctor', '--venue', 'velocity-devnet', '--env', emptyEnv]),
        cli(['demo', '--sim', '--venue', 'solana-sim', '--env', emptyEnv]),
      ]);
      expectPlainUsage(usage);
      // --help is not an option of this CLI; whatever it prints, it names no Solana venue
      expect(printed(dashHelp).trim()).not.toBe('');
      expect(printed(dashHelp)).not.toMatch(SOLANA_WORDS);
      expectRefusedAsOff(doctor);
      expectRefusedAsOff(simDemo);
    },
    SLOW,
  );

  it.each([
    ['yes', ['demo', '--venue', 'velocity-devnet']],
    ['on', ['demo', '--sim', '--venue', 'solana-sim']],
  ])(
    'flag "%s" is off as well',
    async (value, command) => {
      const flag = { CGP_SOLANA: value };
      const [usage, refused] = await Promise.all([cli([], flag), cli([...command, '--env', emptyEnv], flag)]);
      expectPlainUsage(usage);
      expectRefusedAsOff(refused);
    },
    SLOW,
  );

  it(
    'an unknown venue is refused without listing the Solana ones',
    async () => {
      const r = await cli(['doctor', '--venue', 'nope', '--env', emptyEnv]);
      expect(r).toEqual({ code: 1, stdout: '', stderr: 'unknown venue nope; use dreamdex\n' });
    },
    SLOW,
  );
});

const NOT_WIRED =
  'kill is not wired for --venue velocity-devnet; see docs/SOLANA.md for the commands that are\n';

describe('CGP_SOLANA on', () => {
  it(
    'flag "1" or "true": the usage lists both Solana venues and what they are wired for',
    async () => {
      for (const r of await Promise.all([cli([], { CGP_SOLANA: '1' }), cli([], { CGP_SOLANA: 'true' })])) {
        expect(r.code).toBe(0);
        expect(r.stdout).toContain('[--venue velocity-devnet (doctor, demo; Solana devnet)]');
        expect(r.stdout.trimEnd().endsWith('[--venue solana-sim (demo --sim)]')).toBe(true);
      }
    },
    SLOW,
  );

  it(
    'a command that is not wired for a Solana venue refuses before it does anything',
    async () => {
      const r = await cli(['kill', '--venue', 'velocity-devnet', '--env', emptyEnv], { CGP_SOLANA: '1' });
      expect(r).toEqual({ code: 1, stdout: '', stderr: NOT_WIRED });
    },
    SLOW,
  );
});

describe('where the flag is read from', () => {
  it(
    'with --venue, the env file counts too; a value in the process environment wins over it',
    async () => {
      const args = ['kill', '--venue', 'velocity-devnet', '--env', flagOnEnv];
      const [fromFile, processWins] = await Promise.all([cli(args), cli(args, { CGP_SOLANA: 'yes' })]);
      // the file turned the flag on: the refusal is about the command, not about the flag
      expect(fromFile).toEqual({ code: 1, stdout: '', stderr: NOT_WIRED });
      // the file does not override the process environment, and "yes" is off
      expectRefusedAsOff(processWins);
    },
    SLOW,
  );
});
