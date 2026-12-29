import { describe, expect, it } from 'vitest';

import { commit } from '../../../../src/application/commands/commit.js';
import {
  type SubmoduleInitResult,
  submoduleDeinit,
  submoduleInit,
  submoduleSync,
} from '../../../../src/application/commands/submodule.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import { parseGitmodules } from '../../../../src/application/primitives/parse-gitmodules.js';
import { MAX_GITMODULES_BYTES } from '../../../../src/application/primitives/types.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { FILE_MODE, type ObjectId } from '../../../../src/domain/objects/index.js';
import { isUnsafeSubmoduleName } from '../../../../src/domain/submodule/name.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext } from '../primitives/fixtures.js';
import { type IndexRow, seedIndex } from './add-index-fixtures.js';
import { asBareContext } from './fixtures.js';
import { unmergeEntry } from './submodule-fixtures.js';

interface SeedParts {
  readonly gitmodules?: string;
  readonly config?: string;
  readonly head?: string;
}

const SEED_AUTHOR = { name: 'A', email: 'a@x', timestamp: 0, timezoneOffset: '+0000' };

const safePathsOf = (gitmodules: string): ReadonlyArray<string> => [
  ...new Set(
    parseGitmodules(gitmodules).flatMap(({ path }) =>
      path === undefined || isUnsafeSubmoduleName(path) ? [] : [path],
    ),
  ),
];

/** A commit on `main` that records a gitlink at each path. */
const commitGitlinks = async (ctx: Context, paths: ReadonlyArray<string>): Promise<void> => {
  if (paths.length === 0) return;
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  await seedIndex(
    ctx,
    paths.map((path) => ({ path, text: path, mode: FILE_MODE.GITLINK })),
  );
  await commit(ctx, { message: 'gitlinks', author: SEED_AUTHOR });
};

const seed = async (parts: SeedParts = {}) => {
  __resetConfigCacheForTests();
  const ctx = await buildSeededContext();
  const { workDir, gitDir } = ctx.layout;
  await commitGitlinks(ctx, safePathsOf(parts.gitmodules ?? ''));
  await ctx.fs.writeUtf8(`${gitDir}/HEAD`, parts.head ?? 'ref: refs/heads/main\n');
  if (parts.gitmodules !== undefined) {
    await ctx.fs.writeUtf8(`${workDir}/.gitmodules`, parts.gitmodules);
  }
  if (parts.config !== undefined) {
    await ctx.fs.writeUtf8(`${gitDir}/config`, parts.config);
  }
  __resetConfigCacheForTests();
  return ctx;
};

const readConfigText = async (ctx: Awaited<ReturnType<typeof seed>>): Promise<string> => {
  try {
    return await ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);
  } catch {
    return '';
  }
};

const GITMODULES_ONE = '[submodule "libs/a"]\n\tpath = libs/a\n\turl = ../a\n';
const ORIGIN = '[remote "origin"]\n\turl = https://h.x/g/super.git\n';

describe('commands/submodule — init', () => {
  describe('Given a url without a value', () => {
    describe('When init runs', () => {
      it('Then it refuses with CONFIG_MISSING_VALUE and writes nothing', async () => {
        // Arrange
        const config = '[submodule "libs/a"]\n\turl\n';
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });
        const sut = submoduleInit;

        // Act
        let caught: unknown;
        try {
          await sut(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.libs/a.url',
          line: 2,
          source: `${ctx.layout.gitDir}/config`,
        });
        expect(await readConfigText(ctx)).toBe(config);
      });
    });
  });

  describe('Given a url without a value after a line that gives one', () => {
    describe('When init runs', () => {
      it('Then it refuses at the last line and writes nothing', async () => {
        // Arrange
        const config = '[submodule "libs/a"]\n\turl = ../kept\n\turl\n';
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.libs/a.url',
          line: 3,
          source: `${ctx.layout.gitDir}/config`,
        });
        expect(await readConfigText(ctx)).toBe(config);
      });
    });
  });

  describe.each([
    { given: 'alone', lines: '\tupdate\n', line: 4 },
    { given: 'after a line that gives one', lines: '\tupdate = merge\n\tupdate\n', line: 5 },
  ])('Given an update without a value, $given', ({ lines, line }) => {
    describe('When init runs', () => {
      it('Then it registers the url and refuses', async () => {
        // Arrange
        const config = `${ORIGIN}[submodule "libs/a"]\n${lines}`;
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.libs/a.update',
          line,
          source: `${ctx.layout.gitDir}/config`,
        });
        expect(await readConfigText(ctx)).toBe(
          `${config}\tactive = true\n\turl = https://h.x/g/a\n`,
        );
      });
    });
  });

  describe('Given a url without a value beside a line that gives one', () => {
    describe('When init runs', () => {
      it('Then it keeps the url given', async () => {
        // Arrange
        const config = '[submodule "libs/a"]\n\turl\n\turl = ../kept\n';
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ url: '../kept', registered: false });
      });
    });
  });

  describe('Given an un-registered submodule with a relative url', () => {
    describe('When init runs', () => {
      it('Then it writes active + resolved url in git key order', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: ORIGIN });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries).toEqual([
          { name: 'libs/a', path: 'libs/a', url: 'https://h.x/g/a', registered: true },
        ]);
        const text = await readConfigText(ctx);
        expect(text).toContain('[submodule "libs/a"]\n\tactive = true\n\turl = https://h.x/g/a\n');
      });
    });
  });

  describe('Given a malformed core.maxTreeDepth', () => {
    describe('When init runs', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE before reading .gitmodules', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: GITMODULES_ONE,
          config: `${ORIGIN}[core]\n\tmaxTreeDepth = 2.5\n`,
        });

        // Act
        let caught: unknown;
        try {
          await submoduleInit(ctx);
          expect.fail('init did not refuse the malformed class');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
      });
    });

    describe('When init runs on a bare repository', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE, not WORK_TREE_REQUIRED — the class is checked first', async () => {
        // Arrange
        const seeded = await seed({
          gitmodules: GITMODULES_ONE,
          config: `${ORIGIN}[core]\n\tmaxTreeDepth = 2.5\n`,
        });
        const ctx = asBareContext(seeded);

        // Act
        let caught: unknown;
        try {
          await submoduleInit(ctx);
          expect.fail('init did not refuse the malformed class');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
      });
    });
  });

  describe('Given a submodule with a valid update mode', () => {
    describe('When init runs', () => {
      it('Then update is copied after url', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}\tupdate = rebase\n`,
          config: ORIGIN,
        });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ registered: true, update: 'rebase' });
        const text = await readConfigText(ctx);
        expect(text).toContain('\turl = https://h.x/g/a\n\tupdate = rebase\n');
      });
    });
  });

  describe('Given a submodule with a command-form update mode', () => {
    describe('When init runs', () => {
      it('Then it refuses and writes nothing', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}\tupdate = !evil\n`,
          config: ORIGIN,
        });

        // Act + Assert
        try {
          await submoduleInit(ctx);
          expect.fail('init did not reject the invalid update mode');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data).toMatchObject({
            code: 'INVALID_OPTION',
            option: 'submodule.libs/a.update',
            reason: expect.stringContaining("invalid value '!evil'"),
          });
        }
        expect(await readConfigText(ctx)).not.toContain('[submodule "libs/a"]');
      });
    });
  });

  describe('Given a submodule whose url is already registered', () => {
    describe('When init runs', () => {
      it('Then the existing url is preserved and registered is false', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: GITMODULES_ONE,
          config: `${ORIGIN}[submodule "libs/a"]\n\turl = custom://keep\n`,
        });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({ registered: false, url: 'custom://keep' });
        expect(await readConfigText(ctx)).toContain('\turl = custom://keep\n');
      });
    });
  });

  describe('Given no configured remote and a relative url', () => {
    describe('When init runs', () => {
      it('Then the url resolves against the superproject worktree path', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE });

        // Act
        const result = await submoduleInit(ctx);

        // Assert — DEFAULT_WORK_DIR is /repo; ../a off /repo is /a
        expect(result.entries[0]?.url).toBe('/a');
      });
    });
  });

  describe('Given a paths filter', () => {
    describe('When init runs with a matching path', () => {
      it('Then only that submodule is registered', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "libs/b"]\n\tpath = libs/b\n\turl = ../b\n`,
          config: ORIGIN,
        });

        // Act
        const result = await submoduleInit(ctx, { paths: ['libs/b'] });

        // Assert
        expect(result.entries.map((e) => e.path)).toEqual(['libs/b']);
      });
    });

    describe('When init runs with an unmatched path', () => {
      it('Then it refuses with PATHSPEC_NO_MATCH', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: ORIGIN });

        // Act + Assert
        try {
          await submoduleInit(ctx, { paths: ['nope'] });
          expect.fail('init did not reject the unmatched path');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data.code).toBe('PATHSPEC_NO_MATCH');
        }
      });
    });
  });

  describe('Given a .gitmodules row that init must skip, drop, or accept unchanged', () => {
    describe('When init runs', () => {
      it.each([
        {
          label: 'a submodule whose path escapes the worktree is dropped',
          gitmodules: `[submodule "evil"]\n\tpath = ../escape\n\turl = ../x\n${GITMODULES_ONE}`,
        },
        {
          label: 'a submodule section without a path is skipped',
          gitmodules: `[submodule "nopath"]\n\turl = ../x\n${GITMODULES_ONE}`,
        },
        {
          // pad a valid block to exactly MAX_GITMODULES_BYTES bytes — the row
          // still registers; `>` did not trip at exactly the cap.
          label: 'a .gitmodules exactly at the byte cap still parses (the cap is exclusive)',
          gitmodules: `${GITMODULES_ONE}${'\n'.repeat(MAX_GITMODULES_BYTES - GITMODULES_ONE.length)}`,
        },
      ])('Then only libs/a registers ($label)', async ({ gitmodules }) => {
        // Arrange
        const ctx = await seed({ gitmodules, config: ORIGIN });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries.map((e) => e.name)).toEqual(['libs/a']);
      });
    });
  });

  describe('Given a .gitmodules larger than the byte cap', () => {
    describe('When init runs', () => {
      it('Then it refuses with WORKING_TREE_FILE_TOO_LARGE', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: 'x'.repeat(MAX_GITMODULES_BYTES + 1),
          config: ORIGIN,
        });

        // Act + Assert
        try {
          await submoduleInit(ctx);
          expect.fail('init did not reject an oversized .gitmodules');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data.code).toBe('WORKING_TREE_FILE_TOO_LARGE');
        }
      });
    });
  });

  describe('Given the current branch has a non-origin upstream remote', () => {
    describe('When init runs', () => {
      it('Then the relative url resolves against that remote', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: GITMODULES_ONE,
          config:
            '[remote "upstream"]\n\turl = https://up/g/super.git\n[branch "main"]\n\tremote = upstream\n',
        });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries[0]?.url).toBe('https://up/g/a');
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When init runs', () => {
      it('Then the base remote falls back to origin', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: GITMODULES_ONE,
          config: ORIGIN,
          head: `${'a'.repeat(40)}\n`,
        });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries[0]?.url).toBe('https://h.x/g/a');
      });
    });
  });

  describe('Given no .gitmodules in the worktree', () => {
    describe('When init runs', () => {
      it('Then it is a no-op', async () => {
        // Arrange
        const ctx = await seed({ config: ORIGIN });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries).toEqual([]);
      });
    });
  });

  describe('Given a non-repository context', () => {
    describe('When init runs', () => {
      it('Then it throws NOT_A_REPOSITORY', async () => {
        // Arrange
        __resetConfigCacheForTests();
        const ctx = await buildSeededContext();

        // Act + Assert
        try {
          await submoduleInit(ctx);
          expect.fail('init did not reject the non-repository context');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data.code).toBe('NOT_A_REPOSITORY');
        }
      });
    });
  });

  describe('Given an already-registered submodule with a valid update mode', () => {
    describe('When init runs', () => {
      it('Then the preserved entry still carries the update mode', async () => {
        // Arrange — registered url plus a .gitmodules update mode
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}\tupdate = merge\n`,
          config: `${ORIGIN}[submodule "libs/a"]\n\turl = custom://keep\n`,
        });

        // Act
        const result = await submoduleInit(ctx);

        // Assert
        expect(result.entries[0]).toMatchObject({
          registered: false,
          url: 'custom://keep',
          update: 'merge',
        });
      });
    });
  });

  describe('Given a submodule whose url and update mode are both already registered', () => {
    describe('When init runs', () => {
      it('Then the config is left as it was', async () => {
        // Arrange
        const config = `${ORIGIN}[submodule "libs/a"]\n\turl = custom://keep\n\tupdate = rebase\n`;
        const ctx = await seed({ gitmodules: `${GITMODULES_ONE}\tupdate = merge\n`, config });
        const sut = submoduleInit;

        // Act
        await sut(ctx);

        // Assert
        expect(await readConfigText(ctx)).toBe(config);
      });
    });
  });

  describe('Given only a url-less submodule row and no config file', () => {
    describe('When init runs', () => {
      it('Then it writes active and refuses for the missing url', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: '[submodule "x"]\n\tpath = x\n' });
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(noUrlRefusal('x'));
        expect(await readConfigText(ctx)).toBe('[submodule "x"]\n\tactive = true\n');
      });
    });
  });
});

const rowFor = (name: string, path = name): string =>
  `[submodule "${name}"]\n\tpath = ${path}\n\turl = ../${name}\n`;

const URL_A = 'https://h.x/g/a';
const REGISTERED_A = `[submodule "a"]\n\tactive = true\n\turl = ${URL_A}\n`;

const gitlinkAt = (path: string): IndexRow => ({ path, text: path, mode: FILE_MODE.GITLINK });

const refusalOf = async (run: Promise<unknown>): Promise<TsgitError['data']> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
  throw new Error('the command resolved');
};

const noUrlRefusal = (name: string) => ({
  code: 'INVALID_OPTION',
  option: `submodule.${name}.url`,
  reason: 'no url in .gitmodules',
});

const noMatchRefusal = (path: string) => ({
  code: 'PATHSPEC_NO_MATCH',
  pattern: path,
  patterns: [path],
});

const noNameRefusal = (path: string) => ({ code: 'SUBMODULE_NAME_NOT_FOUND', path });

const pathsOf = ({ entries }: SubmoduleInitResult): ReadonlyArray<string> =>
  entries.map((entry) => entry.path);

describe('commands/submodule — init selects from the index', () => {
  describe('Given a .gitmodules row without a gitlink', () => {
    const seeded = async () => {
      const ctx = await seed({ gitmodules: `${rowFor('a')}${rowFor('b')}`, config: ORIGIN });
      await seedIndex(ctx, [gitlinkAt('a')]);
      return ctx;
    };

    describe('When init runs without paths', () => {
      it('Then the row is left out', async () => {
        // Arrange
        const ctx = await seeded();
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
        expect(await readConfigText(ctx)).toBe(`${ORIGIN}${REGISTERED_A}`);
      });
    });

    describe.each([
      { paths: ['b'], missing: 'b' },
      { paths: ['a', 'b'], missing: 'b' },
      { paths: ['a', 'nope'], missing: 'nope' },
    ])('When init runs with $paths', ({ paths, missing }) => {
      it('Then it refuses and registers nothing', async () => {
        // Arrange
        const ctx = await seeded();
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx, { paths }));

        // Assert
        expect(result).toEqual(noMatchRefusal(missing));
        expect(await readConfigText(ctx)).toBe(ORIGIN);
      });
    });
  });

  describe('Given three submodules listed backwards and a tracked file', () => {
    const seeded = async () => {
      const ctx = await seed({
        gitmodules: `${rowFor('c')}${rowFor('b')}${rowFor('a')}`,
        config: ORIGIN,
      });
      await seedIndex(ctx, [
        gitlinkAt('a'),
        gitlinkAt('b'),
        gitlinkAt('c'),
        { path: 'k', text: 'k' },
      ]);
      return ctx;
    };

    describe.each([
      { paths: ['k'], selected: [] },
      { paths: ['a', 'k'], selected: ['a'] },
      { paths: ['c', 'b', 'a'], selected: ['a', 'b', 'c'] },
    ])('When init runs with $paths', ({ paths, selected }) => {
      it('Then it registers the named gitlinks in index order', async () => {
        // Arrange
        const ctx = await seeded();
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx, { paths });

        // Assert
        expect(pathsOf(result)).toEqual(selected);
      });
    });
  });

  describe('Given an unmerged gitlink', () => {
    describe('When init runs', () => {
      it('Then its path is registered once', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: rowFor('a'), config: ORIGIN });
        await unmergeEntry(ctx, 'a');
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
      });
    });
  });

  describe('Given a path unmerged between a file and a gitlink', () => {
    describe('When init runs', () => {
      it('Then its gitlink is registered', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: rowFor('a'), config: ORIGIN });
        await unmergeEntry(ctx, 'a', { 1: FILE_MODE.REGULAR });
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
      });
    });
  });

  describe('Given a gitlink without a row after a registrable one', () => {
    describe('When init runs', () => {
      it('Then it registers the first and refuses the second', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: rowFor('a'), config: ORIGIN });
        await seedIndex(ctx, [gitlinkAt('a'), gitlinkAt('b')]);
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(noNameRefusal('b'));
        expect(await readConfigText(ctx)).toBe(`${ORIGIN}${REGISTERED_A}`);
      });
    });
  });

  describe('Given a row without a url after a registrable one', () => {
    describe('When init runs', () => {
      it('Then it activates the second and refuses for its url', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${rowFor('a')}[submodule "b"]\n\tpath = b\n`,
          config: ORIGIN,
        });
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(noUrlRefusal('b'));
        expect(await readConfigText(ctx)).toBe(
          `${ORIGIN}${REGISTERED_A}[submodule "b"]\n\tactive = true\n`,
        );
      });
    });
  });

  describe('Given a .gitmodules that is only staged', () => {
    describe('When init runs', () => {
      it('Then the staged rows are read', async () => {
        // Arrange
        const ctx = await seed({ config: ORIGIN });
        await seedIndex(ctx, [{ path: '.gitmodules', text: rowFor('a') }, gitlinkAt('a')]);
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
      });
    });
  });

  describe('Given an unmerged .gitmodules', () => {
    describe('When init runs', () => {
      it('Then no row is read and the first gitlink refuses', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: rowFor('a'), config: ORIGIN });
        await seedIndex(ctx, [{ path: '.gitmodules', text: rowFor('a') }, gitlinkAt('a')]);
        await unmergeEntry(ctx, '.gitmodules');
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(noNameRefusal('a'));
        expect(await readConfigText(ctx)).toBe(ORIGIN);
      });
    });
  });

  describe('Given two rows for one path', () => {
    describe('When init runs', () => {
      it('Then the last row counts', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${rowFor('a')}${rowFor('z', 'a')}`,
          config: ORIGIN,
        });
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([
          { name: 'z', path: 'a', url: 'https://h.x/g/z', registered: true },
        ]);
      });
    });
  });

  describe('Given a registered url and a declared update mode', () => {
    describe('When init runs', () => {
      it('Then update is written and the url is kept', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${rowFor('a')}\tupdate = merge\n`,
          config: `${ORIGIN}[submodule "a"]\n\turl = custom://keep\n`,
        });
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([
          { name: 'a', path: 'a', url: 'custom://keep', registered: false, update: 'merge' },
        ]);
        expect(await readConfigText(ctx)).toBe(
          `${ORIGIN}[submodule "a"]\n\turl = custom://keep\n\tupdate = merge\n`,
        );
      });
    });
  });

  describe('Given a deactivated submodule with a registered url', () => {
    describe('When init runs', () => {
      it('Then it is activated and the url is kept', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: rowFor('a'),
          config: `${ORIGIN}[submodule "a"]\n\tactive = false\n\turl = custom://keep\n`,
        });
        const sut = submoduleInit;

        // Act
        await sut(ctx);

        // Assert
        expect(await readConfigText(ctx)).toBe(
          `${ORIGIN}[submodule "a"]\n\tactive = true\n\turl = custom://keep\n`,
        );
      });
    });
  });

  describe('Given submodule.active naming one of two submodules', () => {
    const config = `${ORIGIN}[submodule]\n\tactive = a\n`;
    const seeded = () => seed({ gitmodules: `${rowFor('a')}${rowFor('b')}`, config });

    describe('When init runs without paths', () => {
      it('Then only the named one is registered and no active key is written', async () => {
        // Arrange
        const ctx = await seeded();
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
        expect(await readConfigText(ctx)).toBe(`${config}[submodule "a"]\n\turl = ${URL_A}\n`);
      });
    });

    describe('When init names the other one', () => {
      it('Then it is activated and registered', async () => {
        // Arrange
        const ctx = await seeded();
        const sut = submoduleInit;

        // Act
        await sut(ctx, { paths: ['b'] });

        // Assert
        expect(await readConfigText(ctx)).toBe(
          `${config}[submodule "b"]\n\tactive = true\n\turl = https://h.x/g/b\n`,
        );
      });
    });

    describe('When a gitlink has no row', () => {
      it('Then it is skipped', async () => {
        // Arrange
        const ctx = await seeded();
        await seedIndex(ctx, [gitlinkAt('a'), gitlinkAt('z')]);
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(pathsOf(result)).toEqual(['a']);
      });
    });
  });

  describe.each(['t\tb', 'Icon\r'])('Given a submodule named %j', (name) => {
    describe('When init runs', () => {
      it('Then it is registered', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `[submodule "${name}"]\n\tpath = m\n\turl = ../a\n`,
          config: ORIGIN,
        });
        await seedIndex(ctx, [gitlinkAt('m')]);
        const sut = submoduleInit;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([{ name, path: 'm', url: URL_A, registered: true }]);
      });
    });
  });

  describe.each([
    '../evil',
    '../x\r',
    'a\r/../x',
    'a\r/./x',
    'a\r//x',
    '/\r',
    'C:\r',
    'a\r\\x',
    'a\r/',
    '-\x01',
  ])('Given a row whose name %j is refused', (name) => {
    describe('When init runs', () => {
      it('Then the row is dropped and its gitlink has no name', async () => {
        // Arrange
        const escaped = name.replaceAll('\\', '\\\\');
        const ctx = await seed({
          gitmodules: `[submodule "${escaped}"]\n\tpath = e\n\turl = ../x\n`,
          config: ORIGIN,
        });
        await seedIndex(ctx, [gitlinkAt('e')]);
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result).toEqual(noNameRefusal('e'));
        expect(await readConfigText(ctx)).toBe(ORIGIN);
      });
    });
  });

  describe('Given a name holding a raw line feed', () => {
    describe('When init runs', () => {
      it('Then it refuses the .gitmodules text and writes nothing', async () => {
        // Arrange
        const ctx = await seed({ config: ORIGIN });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitmodules`, rowFor('a\nb', 'm'));
        const sut = submoduleInit;

        // Act
        const result = await refusalOf(sut(ctx));

        // Assert
        expect(result.code).toBe('CONFIG_PARSE_ERROR');
        expect(await readConfigText(ctx)).toBe(ORIGIN);
      });
    });
  });
});

type Seeded = Awaited<ReturnType<typeof seed>>;

const STALE_URL = 'https://h.x/g/stale';
const NEW_URL = 'https://h.x/g/a';

/** What the reader takes for a repository: a HEAD, objects and refs, beside the config. */
const seedRepository = async (ctx: Seeded, dir: string, config: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${dir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.writeUtf8(`${dir}/config`, config);
  await ctx.fs.mkdir(`${dir}/objects`);
  await ctx.fs.mkdir(`${dir}/refs`);
};

const remoteSection = (name: string, url = STALE_URL): string =>
  `[remote "${name}"]\n\turl = ${url}\n`;

const moduleDirOf = (ctx: Seeded, name: string): string => `${ctx.layout.gitDir}/modules/${name}`;

const dotGitOf = (ctx: Seeded, path: string): string => `${ctx.layout.workDir}/${path}/.git`;

const writeGitfile = (ctx: Seeded, path: string, target: string): Promise<void> =>
  ctx.fs.writeUtf8(dotGitOf(ctx, path), `gitdir: ${target}\n`);

/** `libs/a` checked out from its module directory. */
const seedModuleCheckout = async (
  ctx: Seeded,
  config: string = remoteSection('origin'),
): Promise<void> => {
  await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), config);
  await writeGitfile(ctx, 'libs/a', '../../.git/modules/libs/a');
};

const moduleConfigOf = (ctx: Seeded, name = 'libs/a'): Promise<string> =>
  ctx.fs.readUtf8(`${moduleDirOf(ctx, name)}/config`);

const STALE_REGISTRATION = `${ORIGIN}[submodule "libs/a"]\n\tactive = true\n\turl = ${STALE_URL}\n`;

const registeredAs = (url: string): string => STALE_REGISTRATION.replace(STALE_URL, url);

const seedRegistered = (): Promise<Seeded> =>
  seed({ gitmodules: GITMODULES_ONE, config: STALE_REGISTRATION });

const syncEntry = (syncedRemote: boolean, url = NEW_URL) => ({
  name: 'libs/a',
  path: 'libs/a',
  url,
  syncedRemote,
});

describe('commands/submodule — sync', () => {
  describe('Given a fresh clone with nothing initialised', () => {
    describe('When sync runs', () => {
      it('Then it is a no-op (no config writes)', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: ORIGIN });

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(await readConfigText(ctx)).not.toContain('[submodule "libs/a"]');
      });
    });
  });

  describe('Given a malformed core.maxTreeDepth', () => {
    describe('When sync runs', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE before reading .gitmodules', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: GITMODULES_ONE,
          config: `${ORIGIN}[core]\n\tmaxTreeDepth = 2.5\n`,
        });

        // Act
        let caught: unknown;
        try {
          await submoduleSync(ctx);
          expect.fail('sync did not refuse the malformed class');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
      });
    });

    describe('When sync runs on a bare repository', () => {
      it('Then it throws CONFIG_BAD_NUMERIC_VALUE, not WORK_TREE_REQUIRED — the class is checked first', async () => {
        // Arrange
        const seeded = await seed({
          gitmodules: GITMODULES_ONE,
          config: `${ORIGIN}[core]\n\tmaxTreeDepth = 2.5\n`,
        });
        const ctx = asBareContext(seeded);

        // Act
        let caught: unknown;
        try {
          await submoduleSync(ctx);
          expect.fail('sync did not refuse the malformed class');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
      });
    });
  });

  describe('Given an initialised submodule whose .gitmodules url changed', () => {
    describe('When sync runs', () => {
      it('Then the superproject url is overwritten with the resolved url', async () => {
        // Arrange — registered with a stale url; .gitmodules now points at ../moved
        const ctx = await seed({
          gitmodules: '[submodule "libs/a"]\n\tpath = libs/a\n\turl = ../moved\n',
          config: `${ORIGIN}[submodule "libs/a"]\n\tactive = true\n\turl = https://h.x/g/stale\n`,
        });

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([
          { name: 'libs/a', path: 'libs/a', url: 'https://h.x/g/moved', syncedRemote: false },
        ]);
        expect(await readConfigText(ctx)).toContain('\turl = https://h.x/g/moved\n');
      });
    });
  });

  describe('Given an initialised, checked-out submodule', () => {
    describe('When sync runs', () => {
      it("Then the submodule's own remote.origin.url is updated too", async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: GITMODULES_ONE,
          config: `${ORIGIN}[submodule "libs/a"]\n\tactive = true\n\turl = https://h.x/g/stale\n`,
        });
        await seedModuleCheckout(ctx);

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(true)]);
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin', NEW_URL));
      });
    });
  });

  describe('Given a paths filter that excludes an initialised submodule', () => {
    describe('When sync runs', () => {
      it('Then only the matched submodule is synced', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "libs/b"]\n\tpath = libs/b\n\turl = ../b\n`,
          config: `${ORIGIN}[submodule "libs/a"]\n\turl = https://h.x/g/stale\n[submodule "libs/b"]\n\turl = https://h.x/g/stale-b\n`,
        });

        // Act
        const result = await submoduleSync(ctx, { paths: ['libs/a'] });

        // Assert
        expect(result.entries.map((e) => e.path)).toEqual(['libs/a']);
      });
    });
  });

  describe('Given submodules declared but no config file', () => {
    describe('When sync runs', () => {
      it('Then no config file is written (nothing is initialised)', async () => {
        // Arrange — .gitmodules only, no .git/config
        const ctx = await seed({ gitmodules: GITMODULES_ONE });

        // Act
        const result = await submoduleSync(ctx);

        // Assert — the guard suppressed the spurious empty-config write
        expect(result.entries).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/config`)).toBe(false);
      });
    });
  });
});

const WORKTREE_ADMIN = 'libs/a/worktrees/w';

describe('commands/submodule — sync reads each .git', () => {
  describe.each([
    { given: 'a module but no .git', spoil: async (_ctx: Seeded): Promise<void> => {} },
    {
      given: 'an empty directory for .git',
      spoil: (ctx: Seeded): Promise<void> => ctx.fs.mkdir(dotGitOf(ctx, 'libs/a')),
    },
    {
      given: 'a .git that links outside what the file system reaches',
      spoil: (ctx: Seeded): Promise<void> => ctx.fs.symlink('/elsewhere', dotGitOf(ctx, 'libs/a')),
    },
  ])('Given $given', ({ spoil }) => {
    describe('When sync runs', () => {
      it('Then only the superproject url is written', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), remoteSection('origin'));
        await spoil(ctx);

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(false)]);
        expect(await readConfigText(ctx)).toBe(registeredAs(NEW_URL));
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin'));
      });
    });
  });

  describe.each([
    { given: 'names a missing directory', content: 'gitdir: ../nowhere\n' },
    { given: 'leads outside what the file system reaches', content: 'gitdir: /elsewhere\n' },
  ])('Given a .git file that $given', ({ content }) => {
    describe('When sync runs', () => {
      it('Then it writes the superproject url and refuses the gitfile', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), remoteSection('origin'));
        await ctx.fs.writeUtf8(dotGitOf(ctx, 'libs/a'), content);

        // Act
        const result = await refusalOf(submoduleSync(ctx));

        // Assert
        expect(result).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'libs/a/.git' });
        expect(await readConfigText(ctx)).toBe(registeredAs(NEW_URL));
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin'));
      });
    });
  });

  describe('Given a .git file that is garbage', () => {
    describe('When sync runs', () => {
      it('Then it writes the superproject url and refuses the repository', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), remoteSection('origin'));
        await ctx.fs.writeUtf8(dotGitOf(ctx, 'libs/a'), 'garbage\n');

        // Act
        const result = await refusalOf(submoduleSync(ctx));

        // Assert
        expect(result).toEqual({ code: 'NOT_A_REPOSITORY', path: 'libs/a/.git' });
        expect(await readConfigText(ctx)).toBe(registeredAs(NEW_URL));
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin'));
      });
    });
  });

  describe('Given a submodule carrying a repository of its own', () => {
    describe('When sync runs', () => {
      it('Then that repository gets the url', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), remoteSection('origin'));
        await seedRepository(ctx, dotGitOf(ctx, 'libs/a'), remoteSection('origin'));

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(true)]);
        expect(await ctx.fs.readUtf8(`${dotGitOf(ctx, 'libs/a')}/config`)).toBe(
          remoteSection('origin', NEW_URL),
        );
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin'));
      });
    });
  });

  describe('Given a .git file that names the module of another name', () => {
    describe('When sync runs', () => {
      it('Then that module gets the url', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), remoteSection('origin'));
        await seedRepository(ctx, moduleDirOf(ctx, 'other'), remoteSection('origin'));
        await writeGitfile(ctx, 'libs/a', '../../.git/modules/other');

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(true)]);
        expect(await moduleConfigOf(ctx, 'other')).toBe(remoteSection('origin', NEW_URL));
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin'));
      });
    });
  });

  describe('Given a link at the path of the submodule', () => {
    describe('When sync runs', () => {
      it('Then it refuses and writes nothing', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await ctx.fs.symlink('../elsewhere', `${ctx.layout.workDir}/libs/a`);

        // Act
        const result = await refusalOf(submoduleSync(ctx));

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'libs/a' });
        expect(await readConfigText(ctx)).toBe(STALE_REGISTRATION);
      });
    });
  });
});

describe('commands/submodule — sync selects as init does', () => {
  describe('Given a deactivated submodule with a url', () => {
    describe('When sync runs', () => {
      it('Then it is left alone', async () => {
        // Arrange
        const config = `${ORIGIN}[submodule "libs/a"]\n\tactive = false\n\turl = ${STALE_URL}\n`;
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(await readConfigText(ctx)).toBe(config);
      });
    });
  });

  describe('Given an active submodule without a url in the config', () => {
    describe('When sync runs', () => {
      it('Then the url is written', async () => {
        // Arrange
        const config = `${ORIGIN}[submodule "libs/a"]\n\tactive = true\n`;
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(false)]);
        expect(await readConfigText(ctx)).toBe(`${config}\turl = ${NEW_URL}\n`);
      });
    });
  });

  describe('Given a url whose only line has no value and nothing else activating it', () => {
    describe('When sync runs', () => {
      it('Then it refuses the valueless url and writes nothing', async () => {
        // Arrange
        const config = `${ORIGIN}[submodule "libs/a"]\n\turl\n`;
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config });

        // Act
        const result = await refusalOf(submoduleSync(ctx));

        // Assert
        expect(result).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.libs/a.url',
          source: `${ctx.layout.gitDir}/config`,
          line: 4,
        });
        expect(await readConfigText(ctx)).toBe(config);
      });
    });
  });

  describe.each([
    { given: 'active = true', head: '[submodule "libs/a"]\n\tactive = true\n' },
    {
      given: 'submodule.active naming it',
      head: '[submodule]\n\tactive = libs\n[submodule "libs/a"]\n',
    },
  ])('Given a url without a value and $given', ({ head }) => {
    describe('When sync runs', () => {
      it('Then the url is written', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: `${ORIGIN}${head}\turl\n` });

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(false)]);
      });
    });
  });

  describe('Given a gitlink without a row', () => {
    describe('When sync runs', () => {
      it('Then nothing is written', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitmodules`, rowFor('b'));

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(await readConfigText(ctx)).toBe(STALE_REGISTRATION);
      });
    });
  });

  describe('Given a row without a gitlink', () => {
    describe('When sync runs', () => {
      it('Then the row is left out', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedIndex(ctx, [{ path: 'k', text: 'k\n' }]);

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(await readConfigText(ctx)).toBe(STALE_REGISTRATION);
      });
    });

    describe('When sync names its path', () => {
      it('Then it refuses the pathspec', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedIndex(ctx, [{ path: 'k', text: 'k\n' }]);

        // Act
        const result = await refusalOf(submoduleSync(ctx, { paths: ['libs/a'] }));

        // Assert
        expect(result).toEqual(noMatchRefusal('libs/a'));
        expect(await readConfigText(ctx)).toBe(STALE_REGISTRATION);
      });
    });
  });

  describe('Given an unmerged gitlink', () => {
    describe('When sync runs', () => {
      it('Then it is synced once', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await unmergeEntry(ctx, 'libs/a');

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(false)]);
      });
    });
  });

  describe('Given a row without a url', () => {
    describe('When sync runs', () => {
      it('Then an empty url is written in both configs', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedModuleCheckout(ctx);
        await ctx.fs.writeUtf8(
          `${ctx.layout.workDir}/.gitmodules`,
          '[submodule "libs/a"]\n\tpath = libs/a\n',
        );

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(true, '')]);
        expect(await readConfigText(ctx)).toBe(registeredAs(''));
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin', ''));
      });
    });
  });

  describe('Given a .gitmodules that is only staged', () => {
    describe('When sync runs', () => {
      it('Then the staged rows are read', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedIndex(ctx, [{ path: '.gitmodules', text: GITMODULES_ONE }, gitlinkAt('libs/a')]);
        await ctx.fs.rm(`${ctx.layout.workDir}/.gitmodules`);

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(false)]);
      });
    });
  });

  describe('Given an unmerged .gitmodules', () => {
    describe('When sync runs', () => {
      it('Then nothing is written', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedIndex(ctx, [{ path: '.gitmodules', text: GITMODULES_ONE }, gitlinkAt('libs/a')]);
        await unmergeEntry(ctx, '.gitmodules');

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([]);
        expect(await readConfigText(ctx)).toBe(STALE_REGISTRATION);
      });
    });
  });

  describe('Given two rows for one path', () => {
    describe('When sync runs', () => {
      it('Then the last row is synced', async () => {
        // Arrange
        const config = `${ORIGIN}[submodule "libs/a"]\n\turl = ${STALE_URL}\n[submodule "z"]\n\turl = ${STALE_URL}\n`;
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "z"]\n\tpath = libs/a\n\turl = ../z\n`,
          config,
        });

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([
          { name: 'z', path: 'libs/a', url: 'https://h.x/g/z', syncedRemote: false },
        ]);
      });
    });
  });
});

describe('commands/submodule — sync picks the remote of the checkout', () => {
  const BRANCH_FOLLOWS_OTHER = '[branch "main"]\n\tremote = other\n';
  const BRANCH_FOLLOWS_ORIGIN = '[branch "main"]\n\tremote = origin\n';

  describe.each([
    {
      given: 'one remote that is not origin',
      config: remoteSection('upstream'),
      expected: remoteSection('upstream', NEW_URL),
    },
    {
      given: 'a branch that follows another remote',
      config: `${remoteSection('origin')}${remoteSection('other')}${BRANCH_FOLLOWS_OTHER}`,
      expected: `${remoteSection('origin')}${remoteSection('other', NEW_URL)}${BRANCH_FOLLOWS_OTHER}`,
    },
    {
      given: 'a remote that already has the new url',
      config: `${remoteSection('origin')}${remoteSection('other', NEW_URL)}${BRANCH_FOLLOWS_ORIGIN}`,
      expected: `${remoteSection('origin')}${remoteSection('other', NEW_URL)}${BRANCH_FOLLOWS_ORIGIN}`,
    },
    {
      given: 'a branch without a remote among two',
      config: `${remoteSection('origin')}${remoteSection('other')}`,
      expected: `${remoteSection('origin', NEW_URL)}${remoteSection('other')}`,
    },
  ])('Given a checkout with $given', ({ config, expected }) => {
    describe('When sync runs', () => {
      it('Then that remote holds the url', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedModuleCheckout(ctx, config);

        // Act
        await submoduleSync(ctx);

        // Assert
        expect(await moduleConfigOf(ctx)).toBe(expected);
      });
    });
  });

  describe('Given a detached checkout with one remote', () => {
    describe('When sync runs', () => {
      it('Then that remote holds the url', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedModuleCheckout(ctx, remoteSection('upstream'));
        await ctx.fs.writeUtf8(`${moduleDirOf(ctx, 'libs/a')}/HEAD`, `${'1'.repeat(40)}\n`);

        // Act
        await submoduleSync(ctx);

        // Assert
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('upstream', NEW_URL));
      });
    });
  });

  describe('Given a checkout that is a linked worktree of its module', () => {
    describe('When sync runs', () => {
      it('Then the config of the worktree directory is written and the common one is not', async () => {
        // Arrange
        const ctx = await seedRegistered();
        await seedRepository(ctx, moduleDirOf(ctx, 'libs/a'), remoteSection('origin'));
        const admin = moduleDirOf(ctx, WORKTREE_ADMIN);
        await ctx.fs.writeUtf8(`${admin}/HEAD`, 'ref: refs/heads/w\n');
        await ctx.fs.writeUtf8(`${admin}/commondir`, '../..\n');
        await writeGitfile(ctx, 'libs/a', `../../.git/modules/${WORKTREE_ADMIN}`);

        // Act
        const result = await submoduleSync(ctx);

        // Assert
        expect(result.entries).toEqual([syncEntry(true)]);
        expect(await moduleConfigOf(ctx, WORKTREE_ADMIN)).toBe(
          `[remote "origin"]\n\turl = ${NEW_URL}\n`,
        );
        expect(await moduleConfigOf(ctx)).toBe(remoteSection('origin'));
      });
    });
  });
});

const writeWorktreeFile = async (
  ctx: Awaited<ReturnType<typeof seed>>,
  path: string,
  name: string,
): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}/${name}`, 'content\n');
};

/** Seed a checked-out submodule gitdir (empty-tree HEAD) so its status can run. */
const seedCheckedOut = async (
  ctx: Awaited<ReturnType<typeof seed>>,
  name: string,
): Promise<void> => {
  const childGitDir = `${ctx.layout.gitDir}/modules/${name}`;
  const childCtx: Context = Object.freeze({
    ...ctx,
    layout: Object.freeze({ ...ctx.layout, gitDir: childGitDir }),
  });
  const emptyTree = await writeTree(childCtx, []);
  const commitId = await writeObject(childCtx, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree: emptyTree,
      parents: [],
      author: { name: 'A', email: 'a@x', timestamp: 1, timezoneOffset: '+0000' },
      committer: { name: 'A', email: 'a@x', timestamp: 1, timezoneOffset: '+0000' },
      message: 's',
      extraHeaders: [],
    },
  });
  await ctx.fs.writeUtf8(`${childGitDir}/HEAD`, `${commitId}\n`);
};

const failingToRead = (base: Context, file: string, fault: Error): Context => ({
  ...base,
  fs: {
    ...base.fs,
    read: async (path) => {
      if (path === file) throw fault;
      return base.fs.read(path);
    },
  },
});

const NAMES_WORK_TREE = '[core]\n\tbare = false\n\tworktree = ../../../../libs/a\n';

const REGISTERED_ONE = `${ORIGIN}[submodule "libs/a"]\n\tactive = true\n\turl = https://h.x/g/a\n`;

describe('commands/submodule — deinit', () => {
  describe('Given neither paths nor all', () => {
    describe('When deinit runs', () => {
      it('Then it refuses', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });

        // Act + Assert
        try {
          await submoduleDeinit(ctx);
          expect.fail('deinit did not refuse a bare call');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data).toMatchObject({
            code: 'INVALID_OPTION',
            option: 'submodule.deinit',
            reason: expect.stringContaining("use 'all: true'"),
          });
        }
      });
    });
  });

  describe('Given all combined with an explicit pathspec', () => {
    describe('When deinit runs', () => {
      it('Then it refuses the incompatible combination', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });

        // Act + Assert
        try {
          await submoduleDeinit(ctx, { all: true, paths: ['libs/a'] });
          expect.fail('deinit did not refuse all combined with a pathspec');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data).toMatchObject({
            code: 'INVALID_OPTION',
            option: 'submodule.deinit',
            reason: expect.stringContaining('incompatible'),
          });
        }
        // The refusal fires before any config write — the section survives intact.
        expect(await readConfigText(ctx)).toContain('[submodule "libs/a"]');
      });
    });
  });

  describe('Given an un-checked-out submodule with a populated worktree', () => {
    describe('When deinit runs without force', () => {
      it('Then it clears the worktree and removes the config section', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await writeWorktreeFile(ctx, 'libs/a', 'file.txt');

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert
        expect(result.entries).toEqual([
          { name: 'libs/a', path: 'libs/a', url: '../a', cleared: true },
        ]);
        expect(await readConfigText(ctx)).not.toContain('[submodule "libs/a"]');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/libs/a`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/libs/a/file.txt`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/.gitmodules`)).toBe(true);
      });
    });
  });

  describe('Given all=true with two registered submodules', () => {
    describe('When deinit runs', () => {
      it('Then every submodule is cleared and unregistered', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "libs/b"]\n\tpath = libs/b\n\turl = ../b\n`,
          config: `${REGISTERED_ONE}[submodule "libs/b"]\n\turl = https://h.x/g/b\n`,
        });

        // Act
        const result = await submoduleDeinit(ctx, { all: true });

        // Assert
        expect(result.entries.map((e) => e.path)).toEqual(['libs/a', 'libs/b']);
        const text = await readConfigText(ctx);
        expect(text).not.toContain('[submodule "libs/a"]');
        expect(text).not.toContain('[submodule "libs/b"]');
      });
    });
  });

  describe('Given a checked-out submodule with an untracked file', () => {
    describe('When deinit runs without force', () => {
      it('Then it refuses with SUBMODULE_HAS_MODIFICATIONS', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await seedCheckedOut(ctx, 'libs/a');
        await writeWorktreeFile(ctx, 'libs/a', 'dirty.txt');

        // Act + Assert
        try {
          await submoduleDeinit(ctx, { paths: ['libs/a'] });
          expect.fail('deinit did not refuse a dirty submodule');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data).toMatchObject({
            code: 'SUBMODULE_HAS_MODIFICATIONS',
            path: 'libs/a',
          });
        }
        expect(await readConfigText(ctx)).toContain('[submodule "libs/a"]');
      });
    });

    describe('When deinit runs with force', () => {
      it('Then the dirty worktree is discarded', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await seedCheckedOut(ctx, 'libs/a');
        await writeWorktreeFile(ctx, 'libs/a', 'dirty.txt');

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'], force: true });

        // Assert
        expect(result.entries[0]?.cleared).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/libs/a/dirty.txt`)).toBe(false);
      });
    });
  });

  describe('Given a checked-out submodule whose config names its working tree', () => {
    describe.each([
      {
        state: 'its directory standing',
        config: NAMES_WORK_TREE,
        standing: true,
        kept: '[core]\n\tbare = false\n',
      },
      {
        state: 'its directory gone',
        config: NAMES_WORK_TREE,
        standing: false,
        kept: NAMES_WORK_TREE,
      },
      {
        state: 'the key held twice',
        config: `${NAMES_WORK_TREE}\tworktree = other\n`,
        standing: true,
        kept: `${NAMES_WORK_TREE}\tworktree = other\n`,
      },
    ])('When deinit runs, $state', ({ config, standing, kept }) => {
      it('Then the config says what git leaves, and the submodule is unregistered', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await seedCheckedOut(ctx, 'libs/a');
        const moduleConfig = `${ctx.layout.gitDir}/modules/libs/a/config`;
        await ctx.fs.writeUtf8(moduleConfig, config);
        if (standing) await writeWorktreeFile(ctx, 'libs/a', 'file.txt');
        const sut = submoduleDeinit;

        // Act
        await sut(ctx, { paths: ['libs/a'], force: true });

        // Assert
        expect(await ctx.fs.readUtf8(moduleConfig)).toBe(kept);
        expect(await readConfigText(ctx)).not.toContain('[submodule "libs/a"]');
      });
    });
  });

  describe('Given a submodule whose config makes the file system itself fail', () => {
    describe('When deinit runs', () => {
      it('Then the fault of the file system goes through', async () => {
        // Arrange
        const seeded = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await seedCheckedOut(seeded, 'libs/a');
        const moduleConfig = `${seeded.layout.gitDir}/modules/libs/a/config`;
        await seeded.fs.writeUtf8(moduleConfig, NAMES_WORK_TREE);
        await writeWorktreeFile(seeded, 'libs/a', 'file.txt');
        const fault = new Error('the disk is gone');
        const ctx = failingToRead(seeded, moduleConfig, fault);
        const sut = submoduleDeinit;

        // Act
        const result = sut(ctx, { paths: ['libs/a'], force: true });

        // Assert
        await expect(result).rejects.toBe(fault);
      });
    });
  });

  describe('Given a missing worktree directory', () => {
    describe('When deinit runs', () => {
      it('Then cleared is false', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert
        expect(result.entries[0]?.cleared).toBe(false);
      });
    });
  });

  describe('Given a present but empty worktree directory', () => {
    describe('When deinit runs', () => {
      it('Then cleared is false', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/libs/a`);

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert
        expect(result.entries[0]?.cleared).toBe(false);
        expect(await readConfigText(ctx)).not.toContain('[submodule "libs/a"]');
      });
    });
  });

  describe('Given a paths filter with an unmatched path', () => {
    describe('When deinit runs', () => {
      it('Then it refuses with PATHSPEC_NO_MATCH', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });

        // Act + Assert
        try {
          await submoduleDeinit(ctx, { paths: ['nope'] });
          expect.fail('deinit did not reject the unmatched path');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data.code).toBe('PATHSPEC_NO_MATCH');
        }
      });
    });
  });

  describe('Given two submodules where the second is dirty', () => {
    describe('When deinit all runs without force', () => {
      it('Then the first is fully deinit-ed before the second refuses', async () => {
        // Arrange — libs/a un-checked-out (clears cleanly), libs/b checked out + dirty
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "libs/b"]\n\tpath = libs/b\n\turl = ../b\n`,
          config: `${REGISTERED_ONE}[submodule "libs/b"]\n\turl = https://h.x/g/b\n`,
        });
        await writeWorktreeFile(ctx, 'libs/a', 'file.txt');
        await seedCheckedOut(ctx, 'libs/b');
        await writeWorktreeFile(ctx, 'libs/b', 'dirty.txt');

        // Act + Assert
        try {
          await submoduleDeinit(ctx, { all: true });
          expect.fail('deinit did not refuse the dirty second submodule');
        } catch (err) {
          expect((err as TsgitError).data.code).toBe('SUBMODULE_HAS_MODIFICATIONS');
        }
        // libs/a was fully deinit-ed (config removed) before libs/b aborted
        const text = await readConfigText(ctx);
        expect(text).not.toContain('[submodule "libs/a"]');
        expect(text).toContain('[submodule "libs/b"]');
      });
    });
  });

  describe('Given all=true with an unsafe-path row alongside a safe row', () => {
    describe('When deinit runs', () => {
      it('Then the unsafe row is filtered out', async () => {
        // Arrange — an escaping path must never be acted on
        const ctx = await seed({
          gitmodules: `[submodule "evil"]\n\tpath = ../escape\n\turl = ../x\n${GITMODULES_ONE}`,
          config: REGISTERED_ONE,
        });

        // Act
        const result = await submoduleDeinit(ctx, { all: true });

        // Assert — only the safe libs/a is selected
        expect(result.entries.map((e) => e.name)).toEqual(['libs/a']);
      });
    });
  });

  describe('Given a paths deinit while a second submodule is registered', () => {
    describe('When deinit runs', () => {
      it('Then only the named submodule is unregistered', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "libs/b"]\n\tpath = libs/b\n\turl = ../b\n`,
          config: `${REGISTERED_ONE}[submodule "libs/b"]\n\turl = https://h.x/g/b\n`,
        });

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert — libs/b is left registered
        expect(result.entries.map((e) => e.path)).toEqual(['libs/a']);
        expect(await readConfigText(ctx)).toContain('[submodule "libs/b"]');
      });
    });
  });

  describe('Given a submodule absent from config and no config file', () => {
    describe('When deinit runs', () => {
      it('Then no config file is written (nothing to unregister)', async () => {
        // Arrange — .gitmodules only, no .git/config
        const ctx = await seed({ gitmodules: GITMODULES_ONE });

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert — the has-section guard suppressed the spurious empty-config write
        expect(result.entries.map((e) => e.name)).toEqual(['libs/a']);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/config`)).toBe(false);
      });
    });
  });

  describe('Given a deinit of a url-less submodule row', () => {
    describe('When deinit runs', () => {
      it('Then the entry url falls back to the empty string', async () => {
        // Arrange — actionable row (safe path) with no url, registered in config
        const ctx = await seed({
          gitmodules: '[submodule "libs/a"]\n\tpath = libs/a\n',
          config: REGISTERED_ONE,
        });

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert
        expect(result.entries[0]?.url).toBe('');
      });
    });
  });

  describe('Given a checked-out submodule with no modifications', () => {
    describe('When deinit runs without force', () => {
      it('Then the clean guard passes and the section is unregistered', async () => {
        // Arrange — HEAD present (checked out) over an empty worktree matching
        // the empty-tree HEAD: status is clean, so the modifications guard must
        // let it through rather than refuse it.
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });
        await seedCheckedOut(ctx, 'libs/a');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/libs/a`);

        // Act
        const result = await submoduleDeinit(ctx, { paths: ['libs/a'] });

        // Assert
        expect(result.entries.map((e) => e.name)).toEqual(['libs/a']);
        expect(await readConfigText(ctx)).not.toContain('[submodule "libs/a"]');
      });
    });
  });

  describe('Given an empty paths array and no all flag', () => {
    describe('When deinit runs', () => {
      it('Then an empty pathspec counts as no pathspec and refuses', async () => {
        // Arrange
        const ctx = await seed({ gitmodules: GITMODULES_ONE, config: REGISTERED_ONE });

        // Act
        let caught: unknown;
        try {
          await submoduleDeinit(ctx, { paths: [] });
          expect.fail('deinit did not refuse an empty pathspec');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('INVALID_OPTION');
        if (data.code === 'INVALID_OPTION') {
          expect(data.option).toBe('submodule.deinit');
          expect(data.reason).toContain("use 'all: true'");
        }
      });
    });
  });

  describe('Given all=true alongside an empty paths array and two submodules', () => {
    describe('When deinit runs', () => {
      it('Then the empty pathspec is ignored and every submodule is deinit-ed', async () => {
        // Arrange
        const ctx = await seed({
          gitmodules: `${GITMODULES_ONE}[submodule "libs/b"]\n\tpath = libs/b\n\turl = ../b\n`,
          config: `${REGISTERED_ONE}[submodule "libs/b"]\n\turl = https://h.x/g/b\n`,
        });

        // Act — all=true selects every actionable row; the empty pathspec must
        // not narrow the selection to nothing.
        const result = await submoduleDeinit(ctx, { all: true, paths: [] });

        // Assert
        expect(result.entries.map((e) => e.path)).toEqual(['libs/a', 'libs/b']);
        const text = await readConfigText(ctx);
        expect(text).not.toContain('[submodule "libs/a"]');
        expect(text).not.toContain('[submodule "libs/b"]');
      });
    });
  });
});
