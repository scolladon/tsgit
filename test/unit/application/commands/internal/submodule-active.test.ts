import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { isSubmoduleActive } from '../../../../../src/application/commands/internal/submodule-active.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';

const NAME = 'm';
const PATH = 'm' as FilePath;
const URL = '[submodule "m"]\n\turl = /x\n';
const DEACTIVATED = '[submodule "m"]\n\tactive = false\n';
const ACTIVATED = '[submodule "m"]\n\tactive = true\n';
const VALUELESS_ACTIVE = '[submodule "m"]\n\tactive\n';
const activePathspecs = (...values: ReadonlyArray<string>): string =>
  `[submodule]\n${values.map((value) => `\tactive = ${value}\n`).join('')}`;
const VALUELESS_PATHSPEC = '[submodule]\n\tactive\n';

const CASES = [
  ['no submodule configuration', '', false],
  ['a configured url', URL, true],
  ['a configured url and active = false', URL + DEACTIVATED, false],
  ['a valueless per-submodule active', VALUELESS_ACTIVE, true],
  ['a submodule.active pathspec naming the path', activePathspecs('m'), true],
  ['a submodule.active pathspec naming the directory', activePathspecs('m/'), true],
  ['a submodule.active glob matching the path', activePathspecs('m*'), true],
  ['a submodule.active pathspec naming the path below ./', activePathspecs('./m'), true],
  ['a submodule.active pathspec naming the path then /.', activePathspecs('m/.'), true],
  ['a submodule.active pathspec naming the directory twice slashed', activePathspecs('m//'), true],
  ['a submodule.active pathspec climbing back to the path', activePathspecs('x/../m'), true],
  ['a submodule.active glob ending in / over the path', activePathspecs('m*/'), false],
  ['a submodule.active star ending in /', activePathspecs('*/'), false],
  ['a submodule.active question mark ending in /', activePathspecs('?/'), false],
  ['a submodule.active bracket class ending in /', activePathspecs('[m]/'), false],
  [
    'a configured url and a submodule.active pathspec missing the path',
    URL + activePathspecs('zz'),
    false,
  ],
  ['a later submodule.active pathspec naming the path', activePathspecs('zz', 'm'), true],
  [
    'active = true over a submodule.active pathspec missing the path',
    activePathspecs('zz') + ACTIVATED,
    true,
  ],
  ['a valueless submodule.active and a configured url', VALUELESS_PATHSPEC + URL, true],
  ['a valueless submodule.active and no url', VALUELESS_PATHSPEC, false],
  [
    'a submodule.active pathspec naming the path then a valueless one, and no url',
    '[submodule]\n\tactive = m\n\tactive\n',
    false,
  ],
  [
    'a valueless submodule.active then a pathspec naming the path, and no url',
    '[submodule]\n\tactive\n\tactive = m\n',
    false,
  ],
  [
    'active = true over a submodule.active pathspec climbing above the work tree',
    activePathspecs('../m') + ACTIVATED,
    true,
  ],
  [
    'active = true over an empty submodule.active pathspec',
    activePathspecs('""') + ACTIVATED,
    true,
  ],
  [
    'a pathspec climbing above the work tree then a valueless submodule.active, and a url',
    `${activePathspecs('../m')}\tactive\n${URL}`,
    true,
  ],
  ['a submodule.active pathspec and its leading-! twin', activePathspecs('m', '!m'), true],
  ['a leading-! submodule.active pathspec', activePathspecs('!m'), false],
] as const;

describe('isSubmoduleActive', () => {
  describe.each(CASES)('Given %s', (_title, config, expected) => {
    describe('When the submodule is judged', () => {
      it('Then it answers as git judges an active submodule', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, PATH);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('isSubmoduleActive over a nested gitlink', () => {
  describe('Given a submodule.active pathspec naming the nested directory', () => {
    describe('When the submodule is judged', () => {
      it('Then it is active', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, activePathspecs('lib/m/'));
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, 'lib/m' as FilePath);

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('isSubmoduleActive over a gitlink whose path starts with !', () => {
  describe('Given a submodule.active pathspec spelling that path', () => {
    describe('When the submodule is judged', () => {
      it('Then it is active', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, activePathspecs('!m'));
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, '!m' as FilePath);

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

const refusalOf = async (config: string): Promise<TsgitError['data']> => {
  const ctx = createMemoryContext();
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
  try {
    await isSubmoduleActive(ctx, NAME, PATH);
  } catch (error) {
    return (error as TsgitError).data;
  }
  throw new Error('isSubmoduleActive resolved');
};

const OUTSIDE = (path: string) => ({ code: 'PATHSPEC_OUTSIDE_REPO', path }) as const;
const EMPTY = { code: 'EMPTY_PATHSPEC' } as const;

const REFUSALS = [
  [
    'a submodule.active pathspec climbing above the work tree',
    activePathspecs('../m'),
    OUTSIDE('../m'),
  ],
  ['a submodule.active pathspec naming the parent directory', activePathspecs('..'), OUTSIDE('..')],
  [
    'a submodule.active pathspec climbing out through the path',
    activePathspecs('m/../..'),
    OUTSIDE('m/../..'),
  ],
  ['an absolute submodule.active pathspec', activePathspecs('/m'), OUTSIDE('/m')],
  ['a configured url and an empty submodule.active pathspec', URL + activePathspecs('""'), EMPTY],
  ['an outside pathspec before an empty one', activePathspecs('../x', '""'), EMPTY],
  [
    'a pathspec naming the path before an outside one',
    activePathspecs('m', '../x'),
    OUTSIDE('../x'),
  ],
  ['two outside pathspecs', activePathspecs('../x', '../y'), OUTSIDE('../x')],
] as const;

describe('isSubmoduleActive refusing a submodule.active pathspec', () => {
  describe.each(REFUSALS)('Given %s', (_title, config, expected) => {
    describe('When the submodule is judged', () => {
      it('Then it refuses as git dies on the pathspec', async () => {
        // Arrange
        const sut = refusalOf;

        // Act
        const result = await sut(config);

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });
});
