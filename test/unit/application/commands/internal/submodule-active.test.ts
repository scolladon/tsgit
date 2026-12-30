import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  hasActivePathspecs,
  isCoveredByActivePathspecs,
  isSubmoduleActive,
} from '../../../../../src/application/commands/internal/submodule-active.js';
import { deriveContext } from '../../../../../src/application/primitives/derive-context.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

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
  ['an absolute pathspec naming the path in the work tree', activePathspecs('/repo/m'), true],
  ['an absolute pathspec naming the work tree', activePathspecs('/repo'), true],
  ['an absolute pathspec naming the work tree then /', activePathspecs('/repo/'), true],
  ['an absolute pathspec naming the directory in the work tree', activePathspecs('/repo/m/'), true],
  ['an absolute glob matching the path in the work tree', activePathspecs('/repo/m*'), true],
  ['an absolute pathspec climbing back to the path', activePathspecs('/repo/x/../m'), true],
  ['an absolute pathspec missing the path in the work tree', activePathspecs('/repo/zz'), false],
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
const INVALID = (path: string) => ({ code: 'INVALID_PATH', path }) as const;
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
  ['the root as a submodule.active pathspec', activePathspecs('/'), OUTSIDE('/')],
  ['an absolute pathspec climbing above the root', activePathspecs('/..'), OUTSIDE('/..')],
  [
    'an absolute pathspec naming the work tree parent',
    activePathspecs('/repo/..'),
    OUTSIDE('/repo/..'),
  ],
  [
    'an absolute pathspec extending the work tree name',
    activePathspecs('/repos'),
    OUTSIDE('/repos'),
  ],
  [
    'an absolute pathspec spelling the work tree in another case',
    activePathspecs('/REPO/m'),
    OUTSIDE('/REPO/m'),
  ],
  [
    'an absolute pathspec climbing out through the path',
    activePathspecs('/repo/m/../..'),
    OUTSIDE('/repo/m/../..'),
  ],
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

const WORK_TREE = '/repo/w';
const ALIAS = '/repo/alias';

/** A work tree below the adapter root, reached also through a symlink beside it. */
const aliasedContext = async (config: string): Promise<Context> => {
  const root = createMemoryContext();
  const ctx = deriveContext(root, {
    layout: { ...root.layout, workDir: WORK_TREE, gitDir: `${WORK_TREE}/.git` },
  });
  await ctx.fs.mkdir(`${WORK_TREE}/.git`);
  await ctx.fs.symlink(WORK_TREE, ALIAS);
  await ctx.fs.symlink(WORK_TREE, `${WORK_TREE}/link`);
  await ctx.fs.writeUtf8(`${WORK_TREE}/.git/config`, config);
  return ctx;
};

const ALIASED_CASES = [
  ['the path spelt through the work tree', `${WORK_TREE}/m`, true],
  ['the path spelt through a symlink to the work tree', `${ALIAS}/m`, true],
  ['a symlink to the work tree', ALIAS, true],
  ['the path spelt through a symlink inside the work tree', `${WORK_TREE}/link/m`, false],
] as const;

describe('isSubmoduleActive in a work tree reached through a symlink', () => {
  describe.each(ALIASED_CASES)(
    'Given an absolute pathspec naming %s',
    (_title, pattern, expected) => {
      describe('When the submodule is judged', () => {
        it('Then it answers as git judges the path below the work tree', async () => {
          // Arrange
          const ctx = await aliasedContext(activePathspecs(pattern));
          const sut = isSubmoduleActive;

          // Act
          const result = await sut(ctx, NAME, PATH);

          // Assert
          expect(result).toBe(expected);
        });
      });
    },
  );

  describe.each([
    ['through a missing directory', '/repo/nope/x/m', INVALID('/repo/nope')],
    ['below a file', '/repo/file/x/m', INVALID('/repo/file/x')],
    ['ending under a file', '/repo/file/x', INVALID('/repo/file/x')],
    ['ending in a missing entry', '/repo/nope', OUTSIDE('/repo/nope')],
    ['through a symlink loop', '/repo/loop/x/m', INVALID('/repo/loop')],
  ])('Given an absolute pathspec %s', (_title, pattern, expected) => {
    describe('When the submodule is judged', () => {
      it('Then it refuses where git dies on the pattern', async () => {
        // Arrange
        const ctx = await aliasedContext(activePathspecs(pattern));
        await ctx.fs.writeUtf8('/repo/file', 'f\n');
        await ctx.fs.symlink('/repo/loop', '/repo/loop');
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, PATH).catch((error: TsgitError) => error.data);

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });

  describe('Given an absolute pathspec naming a sibling of the work tree', () => {
    describe('When the submodule is judged', () => {
      it('Then it refuses the pathspec as outside the repository', async () => {
        // Arrange
        const ctx = await aliasedContext(activePathspecs('/repo/m'));
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, PATH).catch((error: TsgitError) => error.data);

        // Assert
        expect(result).toEqual(OUTSIDE('/repo/m'));
      });
    });
  });
});

describe('hasActivePathspecs', () => {
  describe.each([
    { title: 'no submodule.active', config: URL, expected: false },
    { title: 'a submodule.active value', config: activePathspecs('zz'), expected: true },
    { title: 'a valueless submodule.active', config: VALUELESS_PATHSPEC, expected: true },
  ])('Given $title', ({ config, expected }) => {
    describe('When the key is looked for', () => {
      it('Then it answers whether the key has a value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
        const sut = hasActivePathspecs;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

const REFUSED_KEYS = [
  {
    given: 'an own active that is no boolean',
    config: `${URL}[submodule "m"]\n\tactive = maybe\n`,
    refusal: {
      code: 'CONFIG_BAD_BOOLEAN_VALUE',
      key: 'submodule.m.active',
      source: '/repo/.git/config',
      value: 'maybe',
    },
  },
  {
    given: 'a url whose last line has no value',
    config: `${URL}\turl\n`,
    refusal: {
      code: 'CONFIG_MISSING_VALUE',
      key: 'submodule.m.url',
      source: '/repo/.git/config',
      line: 3,
    },
  },
];

describe('isSubmoduleActive over a key git refuses', () => {
  describe.each(REFUSED_KEYS)('Given $given', ({ config, refusal }) => {
    describe('When the submodule is judged', () => {
      it('Then the key refuses', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, PATH).catch((error: TsgitError) => error.data);

        // Assert
        expect(result).toEqual(refusal);
      });
    });
  });

  describe.each([
    { given: 'an own active before a valueless url', config: `${DEACTIVATED}\turl\n` },
    {
      given: 'a submodule.active elsewhere before a valueless url',
      config: `${activePathspecs('zz')}[submodule "m"]\n\turl\n`,
    },
    {
      given: 'an own active that is no boolean before one that is',
      config: `[submodule "m"]\n\tactive = maybe\n${DEACTIVATED}`,
    },
  ])('Given $given', ({ config }) => {
    describe('When the submodule is judged', () => {
      it('Then the key that answers decides alone', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
        const sut = isSubmoduleActive;

        // Act
        const result = await sut(ctx, NAME, PATH);

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});

describe('isCoveredByActivePathspecs', () => {
  describe.each([
    { given: 'no submodule.active', config: ACTIVATED, expected: false },
    { given: 'the path itself', config: activePathspecs('l/m'), expected: true },
    { given: 'a star that crosses a directory', config: activePathspecs('l*'), expected: true },
    { given: 'the directory above', config: activePathspecs('l'), expected: false },
    { given: 'the path below ./', config: activePathspecs('./l/m'), expected: false },
    { given: 'a path above the work tree', config: activePathspecs('../m'), expected: false },
    {
      given: 'a second value naming the path',
      config: activePathspecs('zz', 'l/m'),
      expected: true,
    },
    {
      given: 'the path and a later valueless line',
      config: `${activePathspecs('l/m')}\tactive\n`,
      expected: false,
    },
  ])('Given $given', ({ config, expected }) => {
    describe('When the path is looked up', () => {
      it('Then each value is matched as it is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
        const sut = isCoveredByActivePathspecs;

        // Act
        const result = await sut(ctx, 'l/m' as FilePath);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});
