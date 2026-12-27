import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import { lstatIfReachable } from '../../../../src/application/primitives/internal/fs-probes.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { escapedPathOf } from '../../../../src/domain/git-index/index-path-key.js';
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

/** `other` adds the raw file `r\uDCE9` to `main`, which is checked out. */
const withRawFileOnOther = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(workPath(ctx, 'a'), 'a');
  await add(ctx, ['.']);
  await commit(ctx, { message: 'base', author: SUBMODULE_AUTHOR });
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  await trackRaw(ctx, ['r\uDCE9'], '');
  await commit(ctx, { message: 'raw', author: SUBMODULE_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return ctx;
};

describe('Given a staged file below a directory really named with U+FFFD', () => {
  describe('When checkout reaches a commit that adds a raw file whose name decodes to that directory', () => {
    it('Then the staged file stays, on disk and in the index', async () => {
      // Arrange
      const ctx = await withRawFileOnOther();
      await ctx.fs.writeUtf8(workPath(ctx, 'r\uFFFD/x'), 'x');
      await add(ctx, ['r\uFFFD/x']);
      const sut = checkout;

      // Act
      await sut(ctx, { rev: 'other' });

      // Assert
      expect(await ctx.fs.readUtf8(workPath(ctx, 'r\uFFFD/x'))).toBe('x');
      const { entries } = await readIndex(ctx);
      expect(entries.map(escapedPathOf)).toStrictEqual(['a', 'r\uDCE9', 'r\uFFFD/x']);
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
