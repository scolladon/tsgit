/**
 * Cross-tool interop — commits whose text is not UTF-8, with an `encoding` header and without one.
 * git writes each object byte for byte; tsgit reads it and is compared with git.
 *
 * @proves
 *   surface:        commit
 *   bucket:         cross-tool-interop
 *   unique:         a commit holding bytes that are not UTF-8 keeps its id when read and written back
 *   interopSurface: commit
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import { commitBytes, RAW_MESSAGE, type Source, writeRawObject } from './commit-text-fixtures.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { buildTwins, commitAll, disposeStops, write } from './rebase-patch-fixtures.js';

const SETUP_TIMEOUT = 60_000;

const buildBase = (dir: string): void => {
  write(dir, 'f', 'a\n');
  commitAll(dir, 'base');
};

describe.skipIf(!GIT_AVAILABLE)('integration — commit text that is not UTF-8 against git', () => {
  let repo = '';

  beforeAll(() => {
    repo = buildTwins(buildBase).ours;
  }, SETUP_TIMEOUT);

  afterAll(() => {
    disposeStops();
  });

  describe.each<Source>(['header', 'raw'])('Given a %s commit git wrote', (source) => {
    describe('When tsgit reads it and writes it back', () => {
      it('Then the id is the one git gave it', async () => {
        // Arrange
        const id = writeRawObject(repo, 'commit', commitBytes(repo, source, RAW_MESSAGE));
        const sut = await openRepository({ cwd: repo });

        try {
          // Act
          const object = await sut.primitives.readObject(id);
          const result = await sut.primitives.writeObject(object);

          // Assert
          expect(result).toBe(id);
        } finally {
          await sut.dispose();
        }
      });
    });
  });
});
