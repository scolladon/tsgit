/**
 * Lens 3 (total function over a grammar) — a `gitdir:` line is a path, whatever its names, dots,
 * links and missing parts. The kernel is the reference: the repository read is the one it opens
 * from the line as it is spelled, and none where it opens nothing.
 */
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../../../../src/adapters/node/node-adapter.js';
import { probeGitlinkCheckout } from '../../../../../src/application/primitives/internal/gitlink-head.js';
import type { FilePath } from '../../../../../src/domain/objects/object-id.js';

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

let root = '';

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
});

afterAll(() => rm(root, { recursive: true, force: true }));

/** The head the kernel opens from the line as it is spelled, `undefined` where it opens none. */
const headTheKernelOpens = (spelled: string): string | undefined => {
  try {
    return readFileSync(`${spelled}/HEAD`, 'utf8').trim();
  } catch {
    return undefined;
  }
};

const pointerArb = fc
  .tuple(
    fc.boolean(),
    fc.constantFrom('r', 'o'),
    fc.array(fc.constantFrom(...NAMES), { maxLength: 7 }),
  )
  .map(([absolute, first, names]) => ({ absolute, spelled: [first, ...names].join('/') }));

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
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
