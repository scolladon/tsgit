import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { MemoryFileSystem } from '../../../../../src/adapters/memory/memory-file-system.js';
import { configFileTarget } from '../../../../../src/application/primitives/internal/config-file-target.js';
import type { Context } from '../../../../../src/ports/context.js';

/** A repository at `/w/repo` on a file system that reaches past it, with no path guard over it. */
const unguardedContext = (): Context => ({
  ...createMemoryContext(),
  fs: new MemoryFileSystem({ rootDir: '/w', home: '/w/home' }),
  layout: { workDir: '/w/repo', gitDir: '/w/repo/.git', bare: false, refStorage: 'files' },
});

describe('configFileTarget', () => {
  describe('Given a file outside the repository that is no config of the user or the system', () => {
    describe('When configFileTarget runs on its path', () => {
      it('Then it answers that path', async () => {
        // Arrange
        const ctx = unguardedContext();
        const path = '/w/peer/config';
        await ctx.fs.writeUtf8(path, '');
        const sut = configFileTarget;

        // Act
        const result = await sut(ctx, path);

        // Assert
        expect(result).toBe(path);
      });
    });
  });
});
