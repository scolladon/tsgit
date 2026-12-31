import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { linkAt, OUTSIDE_FILES, openWide, THEIRS } from './linked-config-fixtures.js';

const NUM_RUNS = 100;
const ROOTS = ['/w/repo', '/w/admin', '/w/common'] as const;
const OUTSIDE = Object.values(OUTSIDE_FILES);

/** Where the link under test stands, and which call writes through it. */
const arbEntry = () => fc.constantFrom('/w/common/config', '/w/admin/config.worktree');

/** More links on the way, inside the repository or not, up to past those git follows. */
const arbHops = () =>
  fc.uniqueArray(
    fc.oneof(
      fc.tuple(fc.constantFrom(...ROOTS), fc.nat(3)).map(([root, index]) => `${root}/hop-${index}`),
      fc.constantFrom(...OUTSIDE),
    ),
    { maxLength: 6 },
  );

const arbTarget = () =>
  fc.oneof(
    fc.constantFrom(...ROOTS).map((root) => `${root}/kept`),
    fc.constantFrom(...OUTSIDE),
  );

describe('a repository config that is a link, on a file system that reaches past the repository', () => {
  describe('Given any chain of links from it to any file', () => {
    describe('When a setting of the repository is written', () => {
      it('Then no file outside the repository changes', async () => {
        // Arrange
        const property = fc.asyncProperty(
          arbEntry(),
          arbHops(),
          arbTarget(),
          async (entry, hops, target) => {
            const { fs, repo } = await openWide([...OUTSIDE, target]);
            await repo.config.set({ key: 'extensions.worktreeConfig', value: 'true' });
            const chain = [entry, ...hops.filter((hop) => hop !== target), target];
            for (const [index, link] of chain.slice(0, -1).entries()) {
              await linkAt(fs, link, chain[index + 1] as string);
            }
            const sut = repo.config.set;
            const scope = entry.endsWith('.worktree') ? 'worktree' : 'local';

            // Act
            await sut({ key: 'a.b', value: 'ours', scope }).catch(() => undefined);

            // Assert
            for (const file of OUTSIDE) {
              const at = chain.slice(0, -1).indexOf(file);
              if (at === -1) expect(await fs.readUtf8(file)).toBe(THEIRS);
              else expect(await fs.readlink(file)).toBe(chain[at + 1]);
            }
          },
        );
        await fc.assert(property, { numRuns: NUM_RUNS });
      });
    });
  });
});
