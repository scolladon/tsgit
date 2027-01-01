/**
 * Lens 3 (total function over a grammar) — a `gitdir:` line is a path, whatever its names, dots,
 * links and missing parts. The kernel is the reference: the repository read is the one it opens
 * from the line as it is spelled, and none where it opens nothing.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../../../../src/adapters/node/node-adapter.js';
import { probeGitlinkCheckout } from '../../../../../src/application/primitives/internal/gitlink-head.js';
import type { FilePath } from '../../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../../src/ports/context.js';

const NUM_RUNS = 200;
const DIRECTORIES = ['r', 'r/x', 'r/x/y', 'o', 'o/x'];
const LINKS: ReadonlyArray<readonly [at: string, target: string]> = [
  ['r/l', 'x/y'],
  ['o/l', '../r/x'],
  ['r/x/l', '../../o'],
  ['r/gone', 'nowhere'],
  ['r/x/k', '../k'],
];
const NAMES = ['..', '..', '..', '.', '', 'r', 'o', 'x', 'y', 'l', 'k', 'gone', 'nowhere'];

const HAZARD_SEED = 20_261_231;
const HAZARD_RUNS = 300;
/** Past every name and every path a host takes, and more links than any follows in one lookup. */
const TOO_LONG_A_NAME = 'a'.repeat(256);
const PAST_ANY_PATH = './'.repeat(2100);
const LINKS_TRIED = 64;

let root = '';
/** The first link of the chain the kernel refuses to follow to its end. */
let onePast = '';

const isFollowed = (at: string): boolean => {
  try {
    return statSync(at).isDirectory();
  } catch {
    return false;
  }
};

beforeAll(async () => {
  root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'tsgit-gitdir-line-')));
  for (const directory of ['p', ...DIRECTORIES]) mkdirSync(path.join(root, directory));
  DIRECTORIES.forEach((directory, index) => {
    mkdirSync(path.join(root, directory, 'objects'));
    mkdirSync(path.join(root, directory, 'refs'));
    writeFileSync(path.join(root, directory, 'HEAD'), `${String(index + 1).repeat(40)}\n`);
  });
  for (const [at, target] of LINKS) symlinkSync(target, path.join(root, at));
  writeFileSync(path.join(root, 'r/k'), 'k\n');
  mkdirSync(path.join(root, 'r/locked/x'), { recursive: true });
  chmodSync(path.join(root, 'r/locked'), 0o000);
  for (let at = 1; at <= LINKS_TRIED; at++) {
    symlinkSync(at === 1 ? 'x' : `c${at - 1}`, path.join(root, `r/c${at}`));
  }
  const lengths = Array.from({ length: LINKS_TRIED }, (_, index) => index + 1);
  onePast = `c${lengths.find((at) => !isFollowed(path.join(root, `r/c${at}`)))}`;
});

afterAll(async () => {
  chmodSync(path.join(root, 'r/locked'), 0o755);
  await rm(root, { recursive: true, force: true });
});

/** The head the kernel opens from the line as it is spelled, `undefined` where it opens none. */
const headTheKernelOpens = (spelled: string): string | undefined => {
  try {
    return readFileSync(`${spelled}/HEAD`, 'utf8').trim();
  } catch {
    return undefined;
  }
};

/** `r/k` is a file and `r/x` a repository: the text leads there, the kernel does not. */
const OUT_OF_A_FILE = { absolute: false, spelled: 'r/k/../x' };

const pointerArb = fc
  .tuple(
    fc.boolean(),
    fc.constantFrom('r', 'o'),
    fc.array(fc.constantFrom(...NAMES), { maxLength: 7 }),
  )
  .map(([absolute, first, names]) => ({ absolute, spelled: [first, ...names].join('/') }));

const HAZARDS: ReadonlyArray<{ readonly given: string; readonly spell: () => string }> = [
  { given: 'a name no directory can hold', spell: () => `r/${TOO_LONG_A_NAME}` },
  { given: 'a text longer than any path', spell: () => `${PAST_ANY_PATH}r` },
  { given: 'a directory that may not be searched', spell: () => 'r/locked/x' },
  { given: 'a directory it may not climb out of', spell: () => 'r/locked/../x' },
  { given: 'more links than the kernel follows', spell: () => `r/${onePast}` },
  { given: 'such links it climbs out of', spell: () => `r/${onePast}/../y` },
];

const hazardArb = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom('..', '.', 'r', 'x', 'y', 'l') },
      {
        weight: 1,
        arbitrary: fc.constantFrom('long name', 'long path', 'locked', 'one past', 'c3', 'k'),
      },
    ),
    { maxLength: 6 },
  )
  .map((names) => ['r', ...names]);

const spelledFrom = (names: ReadonlyArray<string>): string => {
  const spellings: Readonly<Record<string, string>> = {
    'long name': TOO_LONG_A_NAME,
    'long path': PAST_ANY_PATH,
    'one past': onePast,
  };
  return names.map((name) => spellings[name] ?? name).join('/');
};

const probedHeadOf = async (ctx: Context, pointer: string): Promise<string | undefined> => {
  const sut = probeGitlinkCheckout;
  writeFileSync(path.join(root, 'p/.git'), `gitdir: ${pointer}\n`);
  const result = await sut(ctx, 'p' as FilePath);
  return result.kind === 'repository' ? result.head() : undefined;
};

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a gitdir line the kernel refuses',
  () => {
    describe.each(HAZARDS)('Given a line through $given', ({ spell }) => {
      describe('When the checkout is probed', () => {
        it('Then it is broken', async () => {
          // Arrange
          const ctx = createNodeContext({ workDir: root });
          writeFileSync(path.join(root, 'p/.git'), `gitdir: ../${spell()}\n`);
          const sut = probeGitlinkCheckout;

          // Act
          const result = await sut(ctx, 'p' as FilePath);

          // Assert
          expect(result).toEqual({ kind: 'broken', via: 'gitfile', shown: 'p/.git' });
        });
      });
    });

    describe('Given an arbitrary path of names the kernel takes and names it refuses', () => {
      describe('When the checkout is probed', () => {
        it('Then the repository is the one the kernel reaches, and none where it refuses', async () => {
          const ctx = createNodeContext({ workDir: root });
          await fc.assert(
            fc.asyncProperty(hazardArb, async (names) => {
              // Arrange
              const pointer = `../${spelledFrom(names)}`;

              // Act
              const result = await probedHeadOf(ctx, pointer);

              // Assert
              expect(result).toBe(headTheKernelOpens(`${root}/p/${pointer}`));
            }),
            { numRuns: HAZARD_RUNS, seed: HAZARD_SEED },
          );
        });
      });
    });
  },
);

describe.skipIf(process.platform === 'win32')('a gitdir line', () => {
  describe('Given an arbitrary path of names, dots and links', () => {
    describe('When the checkout is probed', () => {
      it('Then the repository is the one the kernel reaches', async () => {
        const ctx = createNodeContext({ workDir: root });
        const sut = probeGitlinkCheckout;
        await fc.assert(
          fc.asyncProperty(pointerArb, async ({ absolute, spelled }) => {
            // Arrange
            const pointer = `${absolute ? root : '..'}/${spelled}`;
            writeFileSync(path.join(root, 'p/.git'), `gitdir: ${pointer}\n`);

            // Act
            const result = await sut(ctx, 'p' as FilePath);

            // Assert
            const head = result.kind === 'repository' ? await result.head() : undefined;
            const expected = headTheKernelOpens(absolute ? pointer : `${root}/p/${pointer}`);
            expect(head).toBe(expected);
          }),
          { numRuns: NUM_RUNS, examples: [[OUT_OF_A_FILE]] },
        );
      });
    });
  });
});
