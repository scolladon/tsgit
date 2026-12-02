import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { readLocalPushRefs } from '../../../../../src/application/commands/internal/local-push-refs.js';
import { seedRepo } from '../fixtures.js';

const OID = '1'.repeat(40);

describe('readLocalPushRefs', () => {
  describe('Given branches, a tag, a chain of symrefs and a symref loop', () => {
    describe('When the local push refs are read', () => {
      it('Then every ref is listed and each symref maps onto where five hops at most lead it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {
          head: 'refs/heads/main',
          refs: {
            'refs/heads/main': OID,
            'refs/tags/lt': OID,
            'refs/remotes/origin/HEAD': 'ref: refs/remotes/origin/alias',
            'refs/remotes/origin/alias': 'ref: refs/remotes/origin/main',
            'refs/remotes/origin/main': OID,
            'refs/x/a': 'ref: refs/x/b',
            'refs/x/b': 'ref: refs/x/a',
          },
        });
        const sut = readLocalPushRefs;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.names).toEqual([
          'refs/heads/main',
          'refs/remotes/origin/HEAD',
          'refs/remotes/origin/alias',
          'refs/remotes/origin/main',
          'refs/tags/lt',
        ]);
        expect(Object.fromEntries(result.symrefs)).toEqual({
          HEAD: 'refs/heads/main',
          'refs/remotes/origin/HEAD': 'refs/remotes/origin/main',
          'refs/remotes/origin/alias': 'refs/remotes/origin/main',
          'refs/x/a': 'refs/x/a',
          'refs/x/b': 'refs/x/b',
        });
      });
    });
  });

  describe('Given a symref to a missing ref beside a resolving one', () => {
    describe('When the local push refs are read', () => {
      it('Then the dangling symref is no name and listing warns nothing', async () => {
        // Arrange
        const base = createMemoryContext();
        await seedRepo(base, {
          refs: {
            'refs/heads/main': OID,
            'refs/heads/ok': 'ref: refs/heads/main',
            'refs/heads/dang': 'ref: refs/heads/gone',
          },
        });
        const warnings: string[] = [];
        const ctx = { ...base, logger: { warn: (line: string) => warnings.push(line) } };
        const sut = readLocalPushRefs;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.names).toEqual(['refs/heads/main', 'refs/heads/ok']);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given symrefs four and five hops from a branch', () => {
    describe('When the local push refs are read', () => {
      it('Then the four-hop symref is a name and the five-hop one is not', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {
          refs: {
            'refs/heads/main': OID,
            'refs/heads/h4': 'ref: refs/heads/main',
            'refs/heads/h3': 'ref: refs/heads/h4',
            'refs/heads/h2': 'ref: refs/heads/h3',
            'refs/heads/h1': 'ref: refs/heads/h2',
            'refs/heads/c5': 'ref: refs/heads/h1',
          },
        });
        const sut = readLocalPushRefs;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.names).toEqual([
          'refs/heads/h1',
          'refs/heads/h2',
          'refs/heads/h3',
          'refs/heads/h4',
          'refs/heads/main',
        ]);
      });
    });
  });

  describe('Given a symref loop', () => {
    describe('When the local push refs are read', () => {
      it('Then neither ref of the loop is a name and nothing is warned', async () => {
        // Arrange
        const base = createMemoryContext();
        await seedRepo(base, {
          refs: {
            'refs/heads/main': OID,
            'refs/x/a': 'ref: refs/x/b',
            'refs/x/b': 'ref: refs/x/a',
          },
        });
        const warnings: string[] = [];
        const ctx = { ...base, logger: { warn: (line: string) => warnings.push(line) } };
        const sut = readLocalPushRefs;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.names).toEqual(['refs/heads/main']);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When the local push refs are read', () => {
      it('Then HEAD maps onto no ref', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { head: OID, refs: { 'refs/heads/main': OID } });
        const sut = readLocalPushRefs;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.symrefs.has('HEAD')).toBe(false);
      });
    });
  });
});
