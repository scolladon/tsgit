import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import { lstatIfReachable } from '../../../../src/application/primitives/internal/fs-probes.js';
import { materializeTree } from '../../../../src/application/primitives/materialize-tree.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import { escapedPathOf } from '../../../../src/domain/git-index/index-path-key.js';
import type { FilePath, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  MERGE,
  REMOVALS,
  type Removal,
  replaceIndexEntries,
  trackRaw,
} from './raw-name-before-removal-fixtures.js';
import {
  GITMODULES_IN,
  SUBMODULE_AUTHOR,
  withNestedSubmodule,
  withSubmodule,
  workPath,
} from './submodule-fixtures.js';

/** The code `run` refuses with, `undefined` when it ran. */
const codeOf = async ({ run }: Pick<Removal, 'run'>, ctx: Context): Promise<string | undefined> => {
  try {
    await run(ctx);
    return undefined;
  } catch (error) {
    return (error as TsgitError).data.code;
  }
};

const RAW_NAMES = [
  {
    given: 'a file whose name is not UTF-8 beside the tracked one that has its U+FFFD spelling',
    tracked: ['f\uFFFD'],
    ignore: '',
    raw: 'f\uDCE9',
  },
  {
    given: 'a file whose name is not UTF-8 and reads as an ignored one',
    tracked: ['b'],
    ignore: 'f\uFFFD\n',
    raw: 'f\uDCE9',
  },
  {
    given:
      'a directory whose name is not UTF-8 beside the tracked one that has its U+FFFD spelling',
    tracked: ['f\uFFFD/x'],
    ignore: '',
    raw: 'f\uDCE9/x',
  },
];

describe.each(RAW_NAMES)('Given $given', ({ tracked, ignore, raw }) => {
  describe.each(REMOVALS)('When $command is about to remove its directory, unforced', (removal) => {
    it('Then it counts as content to keep', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(tracked, ignore);
      await ctx.fs.writeUtf8(`${directory}/${raw}`, 'precious');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBe(removal.refusal);
      expect(await ctx.fs.readUtf8(`${directory}/${raw}`)).toBe('precious');
    });
  });
});

const RAW_PATTERNS = [
  { given: 'a file really named with U+FFFD', ignore: 'f\uDCE9\n', real: 'f\uFFFD' },
  {
    given: 'a file in a directory really named with U+FFFD',
    ignore: 'n\uDCE9/\n',
    real: 'n\uFFFD/x',
  },
  { given: 'such a file under an anchored pattern', ignore: '/d/f\uDCE9\n', real: 'f\uFFFD' },
  { given: 'such a file under a pattern with a star', ignore: '\uDCE9*\n', real: '\uFFFDb' },
];

describe.each(RAW_PATTERNS)(
  'Given $given, which an ignore pattern that is not UTF-8 decodes to',
  ({ ignore, real }) => {
    describe.each([...REMOVALS, MERGE])(
      'When $command is about to remove its directory, unforced',
      (removal) => {
        it('Then it counts as content to keep', async () => {
          // Arrange
          const { ctx, directory } = await removal.seed(['b'], ignore);
          await ctx.fs.writeUtf8(`${directory}/${real}`, 'precious');
          const sut = codeOf;

          // Act
          const result = await sut(removal, ctx);

          // Assert
          expect(result).toBe(removal.refusal);
          expect(await ctx.fs.readUtf8(`${directory}/${real}`)).toBe('precious');
        });
      },
    );
  },
);

describe('Given a file whose name is not UTF-8 in an ignored directory', () => {
  describe.each(REMOVALS)('When $command is about to remove what holds it, unforced', (removal) => {
    it('Then it goes with that directory', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(['b'], 'node_modules/\n');
      await ctx.fs.writeUtf8(`${directory}/node_modules/f\uDCE9`, 'built');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBeUndefined();
      expect(await lstatIfReachable(ctx.fs, `${directory}/node_modules/f\uDCE9`)).toBeUndefined();
    });
  });
});

/** The commands of the table that remove the directory whatever stands in it: the others remove what holds it. */
const IGNORED_WHOLE = [...REMOVALS, MERGE];

describe('Given a file whose name is not UTF-8 in a directory that is itself ignored', () => {
  describe.each(IGNORED_WHOLE)('When $command removes that directory, unforced', (removal) => {
    it('Then it goes with it', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(['b'], '/d/\n');
      await ctx.fs.writeUtf8(`${directory}/f\uDCE9`, 'built');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBeUndefined();
      expect(await lstatIfReachable(ctx.fs, `${directory}/f\uDCE9`)).toBeUndefined();
    });
  });
});

const TRACKED_RAW = [
  { where: 'at the top of an ignored directory', raw: 'f\uDCE9', ignore: '/d/\n' },
  { where: 'below an ignored directory', raw: 'n/f\uDCE9', ignore: '/d/\n' },
  { where: 'in an ignored directory below', raw: 'n/f\uDCE9', ignore: 'n/\n' },
];

describe.each(TRACKED_RAW)(
  'Given a tracked file whose name is not UTF-8 $where',
  ({ raw, ignore }) => {
    describe.each(IGNORED_WHOLE)('When $command is about to remove it, unforced', (removal) => {
      it('Then it counts as content to keep, for nothing compared it', async () => {
        // Arrange
        const { ctx, directory } = await removal.seed(['b', raw], ignore);
        await ctx.fs.writeUtf8(`${directory}/${raw}`, 'edited');
        const sut = codeOf;

        // Act
        const result = await sut(removal, ctx);

        // Assert
        expect(result).toBe(removal.refusal);
        expect(await ctx.fs.readUtf8(`${directory}/${raw}`)).toBe('edited');
      });
    });
  },
);

const CHECKOUT_AND_MERGE = [...REMOVALS.filter(({ command }) => command === 'checkout'), MERGE];

describe('Given a tracked raw file the index alone holds, in a directory another commit holds as a file', () => {
  describe.each(CHECKOUT_AND_MERGE)('When $command reaches that commit', (removal) => {
    it('Then the file replaces the directory', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(['b', 'f\uDCE9'], '');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBeUndefined();
      expect(await ctx.fs.readUtf8(directory)).toBe('file');
    });
  });
});

describe.each(['keep', 'd2'])(
  'Given a tracked raw file present in %s, beside a directory d another commit holds as a file',
  (beside) => {
    describe.each(CHECKOUT_AND_MERGE)('When $command reaches that commit', (removal) => {
      it('Then the file replaces d alone', async () => {
        // Arrange
        const { ctx, directory } = await removal.seed(['b'], '');
        await trackRaw(ctx, ['f\uDCE9'], beside);
        await commit(ctx, { message: 'raw beside', author: SUBMODULE_AUTHOR });
        await ctx.fs.writeUtf8(workPath(ctx, `${beside}/f\uDCE9`), 'edited');
        const sut = codeOf;

        // Act
        const result = await sut(removal, ctx);

        // Assert
        expect(result).toBeUndefined();
        expect(await ctx.fs.readUtf8(directory)).toBe('file');
      });
    });
  },
);

const REAL_TWINS = [
  { given: 'a file', tracked: 'f\uDCE9', real: 'f\uFFFD' },
  { given: 'a directory', tracked: 'f\uDCE9/x', real: 'f\uFFFD/x' },
];

describe.each(REAL_TWINS)(
  'Given $given really named with U+FFFD beside a tracked raw name that decodes to it',
  ({ tracked, real }) => {
    describe.each(IGNORED_WHOLE)('When $command is about to remove it, unforced', (removal) => {
      it('Then it counts as untracked content', async () => {
        // Arrange
        const { ctx, directory } = await removal.seed(['b', tracked], '');
        await ctx.fs.writeUtf8(`${directory}/${real}`, 'precious');
        const sut = codeOf;

        // Act
        const result = await sut(removal, ctx);

        // Assert
        expect(result).toBe(removal.refusal);
        expect(await ctx.fs.readUtf8(`${directory}/${real}`)).toBe('precious');
      });
    });
  },
);

describe('Given a directory really named with U+FFFD beside a tracked raw directory that decodes to it', () => {
  describe('When a cone leaves the raw one out', () => {
    it('Then the real one is not looked at', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/keep/a`, 'a');
      await add(ctx, ['.']);
      await trackRaw(ctx, ['f'], 'r\uDCE9');
      await commit(ctx, { message: 'base', author: SUBMODULE_AUTHOR });
      await ctx.fs.mkdir(`${ctx.layout.workDir}/r\uFFFD`);
      const sut = sparseCheckoutSet;

      // Act
      await sut(ctx, { patterns: ['keep'], cone: true });

      // Assert
      expect(await ctx.fs.exists(`${ctx.layout.workDir}/r\uFFFD`)).toBe(true);
    });
  });
});

describe('Given an empty raw directory where the index tracks a file', () => {
  describe('When a cone leaves it out', () => {
    it('Then it stays', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(workPath(ctx, 'keep/a'), 'a');
      await add(ctx, ['.']);
      await trackRaw(ctx, ['f'], 'r\uDCE9');
      await commit(ctx, { message: 'base', author: SUBMODULE_AUTHOR });
      await ctx.fs.mkdir(workPath(ctx, 'r\uDCE9'));
      const sut = sparseCheckoutSet;

      // Act
      await sut(ctx, { patterns: ['keep'], cone: true });

      // Assert
      expect(await ctx.fs.exists(workPath(ctx, 'r\uDCE9'))).toBe(true);
    });
  });
});

/** `other` adds the file `raw`, whose path is not UTF-8, to `main`, which is checked out. */
const withRawFileOnOther = async (raw: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(workPath(ctx, 'a'), 'a');
  await add(ctx, ['.']);
  await commit(ctx, { message: 'base', author: SUBMODULE_AUTHOR });
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  await trackRaw(ctx, [raw], '');
  await commit(ctx, { message: 'raw', author: SUBMODULE_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return ctx;
};

const COLLIDING_ONCE_DECODED = [
  {
    given: 'a staged file below a directory that a raw file name decodes to',
    raw: 'r\uDCE9',
    real: 'r\uFFFD/x',
  },
  {
    given: 'a staged file that a raw directory name decodes to',
    raw: 'r\uDCE9/x',
    real: 'r\uFFFD',
  },
];

const switchToOther = async (ctx: Context): Promise<ReadonlyArray<IndexEntry>> => {
  await checkout(ctx, { rev: 'other' });
  return (await readIndex(ctx)).entries;
};

const switchUnder =
  (pattern: string) =>
  async (ctx: Context): Promise<ReadonlyArray<IndexEntry>> => {
    await sparseCheckoutSet(ctx, { patterns: [pattern], cone: false });
    return switchToOther(ctx);
  };

const restorePath = async (ctx: Context, raw: string): Promise<ReadonlyArray<IndexEntry>> => {
  const other = await readObject(ctx, await resolveRef(ctx, 'refs/heads/other' as RefName));
  if (other.type !== 'commit') throw new Error('expected a commit');
  const { newIndexEntries } = await materializeTree(ctx, {
    targetTree: other.data.tree,
    currentIndex: await readIndex(ctx),
    paths: new Set([raw as FilePath]),
  });
  return newIndexEntries;
};

const ARRIVALS = [
  { when: 'checkout reaches the commit that adds the raw one', arrive: switchToOther },
  { when: 'checkout reaches it under the pattern /*', arrive: switchUnder('/*') },
  { when: 'checkout reaches it under the pattern /a', arrive: switchUnder('/a') },
  { when: 'the raw path alone is restored', arrive: restorePath },
];

describe.each(COLLIDING_ONCE_DECODED)('Given $given', ({ raw, real }) => {
  describe.each(ARRIVALS)('When $when', ({ arrive }) => {
    it('Then the index holds both', async () => {
      // Arrange
      const ctx = await withRawFileOnOther(raw);
      await ctx.fs.writeUtf8(workPath(ctx, real), 'x');
      await add(ctx, [real]);
      const sut = arrive;

      // Act
      const result = await sut(ctx, raw);

      // Assert
      expect(result.map(escapedPathOf)).toStrictEqual(['a', raw, real]);
    });
  });

  describe('When checkout reaches the commit that adds the raw one, on disk', () => {
    it('Then the staged file stays there', async () => {
      // Arrange
      const ctx = await withRawFileOnOther(raw);
      await ctx.fs.writeUtf8(workPath(ctx, real), 'x');
      await add(ctx, [real]);
      const sut = checkout;

      // Act
      await sut(ctx, { rev: 'other' });

      // Assert
      expect(await ctx.fs.readUtf8(workPath(ctx, real))).toBe('x');
    });
  });
});

describe('Given an assume-unchanged file named with U+FFFD rewritten since, and a raw name that decodes to it', () => {
  describe('When checkout reaches a commit that changes the file', () => {
    it('Then it is judged on its own entry, and stays', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      const file = workPath(ctx, 'f\uFFFD');
      await ctx.fs.writeUtf8(file, 'one');
      await add(ctx, ['.']);
      await trackRaw(ctx, ['f\uDCFF'], '');
      await commit(ctx, { message: 'base', author: SUBMODULE_AUTHOR });
      await branchCreate(ctx, { name: 'other' });
      await checkout(ctx, { rev: 'other' });
      await ctx.fs.writeUtf8(file, 'other');
      await add(ctx, ['f\uFFFD']);
      await commit(ctx, { message: 'changed', author: SUBMODULE_AUTHOR });
      await checkout(ctx, { rev: 'main' });
      const { entries } = await readIndex(ctx);
      await replaceIndexEntries(
        ctx,
        entries.map((entry) =>
          entry.pathBytes === undefined
            ? {
                ...entry,
                mtimeSeconds: entry.mtimeSeconds - 5,
                flags: { ...entry.flags, assumeValid: true },
              }
            : entry,
        ),
      );
      const removal = { run: () => checkout(ctx, { rev: 'other' }) };
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBe('CHECKOUT_OVERWRITE_DIRTY');
      expect(await ctx.fs.readUtf8(file)).toBe('one');
    });
  });
});

const IGNORE_MODES = ['all', 'untracked', 'dirty'];

const SUBMODULE_REMOVALS = REMOVALS.filter(({ command }) => command.includes('submodule'));

describe.each(IGNORE_MODES)('Given a nested submodule configured with ignore = %s', (mode) => {
  describe.each(['plain', 'f\uDCE9'])('When it holds the untracked file %j', (file) => {
    it.each(SUBMODULE_REMOVALS)('Then $command refuses, whatever the mode', async (removal) => {
      // Arrange
      const fixture = await withSubmodule();
      await withNestedSubmodule(fixture, { gitmodules: `${GITMODULES_IN}\tignore = ${mode}\n` });
      const { ctx } = fixture;
      await ctx.fs.writeUtf8(
        workPath(ctx, '.gitmodules'),
        '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n',
      );
      await ctx.fs.writeUtf8(workPath(ctx, `sub/in/${file}`), 'precious');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBe(removal.refusal);
      expect(await ctx.fs.readUtf8(workPath(ctx, `sub/in/${file}`))).toBe('precious');
    });
  });
});
