import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { submoduleAdd } from '../../../../src/application/commands/submodule.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../src/application/primitives/read-index.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext } from '../primitives/fixtures.js';
import { buildSubmoduleRemote } from './submodule-network-fixture.js';

const SUB_URL = 'https://remote.example/sub.git';
const RUNS = 60;
const SEED = 200;

const SEGMENTS = [
  '.git',
  '.GIT',
  '.Git',
  'git~1',
  'GIT~1',
  '.git ',
  '.git.',
  '.git\u200c',
  '.git::$INDEX_ALLOCATION',
  'hooks',
  'a',
];

const arbPath = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 3 })
    .map((segments) => segments.join('/'));

const seedSuperproject = async (ignoreCase: boolean): Promise<Context> => {
  const base = await buildSeededContext();
  const { transport } = await buildSubmoduleRemote(base, {
    branches: [{ name: 'main', file: 'lib.txt', content: 'lib v1\n' }],
    head: 'main',
  });
  await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  await base.fs.writeUtf8(
    `${base.layout.gitDir}/config`,
    `[core]\n\tignorecase = ${String(ignoreCase)}\n`,
  );
  return { ...base, transport };
};

/** `undefined` once added, else the refusal; anything that is no refusal goes through. */
const refusalOf = async (added: Promise<unknown>): Promise<TsgitError | undefined> => {
  try {
    await added;
    return undefined;
  } catch (error) {
    if (error instanceof TsgitError) return error;
    throw error;
  }
};

describe('Given a path made of components git takes for its own directory', () => {
  describe('When add runs', () => {
    it('Then the index it leaves is one its reader takes', async () => {
      // Arrange
      const sut = submoduleAdd;
      await fc.assert(
        fc.asyncProperty(arbPath(), fc.boolean(), async (path, ignoreCase) => {
          const ctx = await seedSuperproject(ignoreCase);

          // Act
          await refusalOf(sut(ctx, { url: SUB_URL, path, name: 'q' }));

          // Assert
          invalidateIndexCache(ctx);
          const { entries } = await readIndex(ctx);
          expect(entries.every((entry) => ['.gitmodules', path].includes(entry.path))).toBe(true);
        }),
        { numRuns: RUNS, seed: SEED },
      );
    });
  });
});
