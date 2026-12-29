import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  assertDiffConfigValid,
  assertOperationalRepositoryWithDiffConfig,
  type DiffConfigGate,
} from '../../../../../src/application/primitives/internal/diff-config-gate.js';
import { assertOperationalRepository } from '../../../../../src/application/primitives/internal/repo-state.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { Context } from '../../../../../src/ports/context.js';

const IC = '[core]\n\tignorecase = maybe\n';
const REN = '[diff]\n\trenames = maybe\n';
const K1 = '[diff "foo"]\n\talgorithm\n';
const K11 = '[diff]\n\talgorithm = bogus\n';
const K12 = '[diff]\n\tignoreSubmodules = bogus\n';
const K4 = '[diff]\n\trenamelimit = abc\n';
const SBE = '[diff]\n\tsuppressBlankEmpty = maybe\n';
const SBE_ALIAS = '[diff]\n\tsuppress-blank-empty = maybe\n';
const IH = '[diff]\n\tindentHeuristic = maybe\n';
const CLEANUP = '[commit]\n\tcleanup\n';

const seededCtx = async (config: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
  return ctx;
};

const withoutWorkTree = (ctx: Context): Context => {
  const { workDir: _workDir, ...layout } = ctx.layout;
  return { ...ctx, layout: { ...layout, bare: true } };
};

const catchTsgitError = async (thunk: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await thunk();
  } catch (err) {
    return err as TsgitError;
  }
  throw new Error('expected thunk to throw');
};

describe('assertOperationalRepositoryWithDiffConfig', () => {
  describe('Given the userdiff class', () => {
    describe('When a driver string key is valueless', () => {
      it('Then it refuses with the key, source and line', async () => {
        // Arrange
        const ctx = await seededCtx(K1);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'userdiff' }));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_MISSING_VALUE',
          key: 'diff.foo.algorithm',
          line: 2,
        });
      });
    });

    describe.each([
      { label: 'diff.renames = maybe', config: REN },
      { label: 'diff.renamelimit = abc', config: K4 },
      {
        label: 'a subsectionless [diff] cachetextconv = maybe',
        config: '[diff]\n\tcachetextconv = maybe\n',
      },
      { label: 'a subsectionless [diff] textconv valueless', config: '[diff]\n\ttextconv\n' },
    ])('When $label', ({ config }) => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff: 'userdiff' });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });

    describe.each(['textconv', 'command', 'funcname', 'xfuncname', 'wordregex'])(
      'When diff.MyDriver.%s is valueless',
      (key) => {
        it('Then it refuses with CONFIG_MISSING_VALUE naming its line', async () => {
          // Arrange
          const ctx = await seededCtx(`[diff "MyDriver"]\n\tbinary = true\n\t${key}\n`);
          const sut = assertOperationalRepositoryWithDiffConfig;

          // Act
          const caught = await catchTsgitError(() => sut(ctx, { diff: 'userdiff' }));

          // Assert
          expect(caught.data).toMatchObject({
            code: 'CONFIG_MISSING_VALUE',
            key: `diff.MyDriver.${key}`,
            line: 3,
          });
        });
      },
    );

    describe.each([
      {
        config: '[diff "MyDriver"]\n\tcachetextconv = maybe\n',
        key: 'diff.MyDriver.cachetextconv',
      },
      {
        config: '[diff "MyDriver"]\n\ttrustExitCode = maybe\n',
        key: 'diff.MyDriver.trustexitcode',
      },
    ])('When $key holds a value git refuses', ({ config, key }) => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'userdiff' }));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key,
          value: 'maybe',
        });
      });
    });
  });

  describe('Given the blame class', () => {
    describe('When diff.algorithm is unknown', () => {
      it('Then it refuses with CONFIG_UNKNOWN_VALUE', async () => {
        // Arrange
        const ctx = await seededCtx(K11);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'blame' }));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_UNKNOWN_VALUE',
          key: 'diff.algorithm',
          value: 'bogus',
          line: 2,
        });
      });
    });
  });

  describe('Given the basic class', () => {
    describe('When diff.renamelimit is not an integer', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE', async () => {
        // Arrange
        const ctx = await seededCtx(K4);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'basic' }));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'diff.renamelimit',
          value: 'abc',
          reason: 'invalid unit',
        });
      });
    });

    describe('When diff.renames = maybe', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx(REN);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff: 'basic' });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given the ui class', () => {
    describe.each([
      {
        label: 'diff.renames = maybe',
        config: REN,
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'diff.renames',
      },
      {
        label: 'diff.renamelimit = abc',
        config: K4,
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'diff.renamelimit',
      },
      {
        label: 'diff.algorithm = bogus',
        config: K11,
        code: 'CONFIG_UNKNOWN_VALUE',
        key: 'diff.algorithm',
      },
      {
        label: 'diff.ignoreSubmodules = bogus',
        config: K12,
        code: 'CONFIG_INVALID_ENUM_VALUE',
        key: 'diff.ignoresubmodules',
      },
    ])('When $label', ({ config, code, key }) => {
      it('Then it refuses', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'ui' }));

        // Assert
        expect(caught.data).toMatchObject({ code, key });
      });
    });
  });

  describe('Given the status class', () => {
    describe.each([
      { config: '[status]\n\trenames = maybe\n', key: 'status.renames' },
      { config: REN, key: 'diff.renames' },
    ])('When $key = maybe', ({ config, key }) => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'status' }));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key,
          value: 'maybe',
        });
      });
    });

    describe.each([
      {
        label: 'diff.algorithm = bogus',
        config: K11,
        code: 'CONFIG_UNKNOWN_VALUE',
        key: 'diff.algorithm',
      },
      {
        label: 'diff.ignoreSubmodules = bogus',
        config: K12,
        code: 'CONFIG_INVALID_ENUM_VALUE',
        key: 'diff.ignoresubmodules',
      },
    ])('When $label', ({ config, code, key }) => {
      it('Then it refuses with the key, value and line', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'status' }));

        // Assert
        expect(caught.data).toMatchObject({ code, key, value: 'bogus', line: 2 });
      });
    });

    describe.each([
      {
        label: 'status.renames = false then diff.renames = maybe',
        config: `[status]\n\trenames = false\n${REN}`,
      },
      {
        label: 'status.renamelimit = 5 then diff.renamelimit = abc',
        config: `[status]\n\trenamelimit = 5\n${K4}`,
      },
    ])('When $label', ({ config }) => {
      it('Then it resolves because status intercepts the diff key', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff: 'status' });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });
  });

  describe.each([
    { config: SBE, key: 'diff.suppressblankempty', refusing: ['basic', 'ui', 'status'] },
    { config: SBE_ALIAS, key: 'diff.suppress-blank-empty', refusing: ['basic', 'ui', 'status'] },
    { config: IH, key: 'diff.indentheuristic', refusing: ['basic', 'ui', 'status', 'blame'] },
  ] as const)('Given $key = maybe', ({ config, key, refusing }) => {
    describe.each(refusing)('When the %s class gates', (diff) => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff }));

        // Assert
        expect(caught.data).toEqual({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key,
          value: 'maybe',
          source: `${ctx.layout.gitDir}/config`,
        });
      });
    });
  });

  describe.each([
    { label: 'the none class and suppressBlankEmpty', diff: 'none', config: SBE },
    { label: 'the none class and indentHeuristic', diff: 'none', config: IH },
    { label: 'the userdiff class and suppressBlankEmpty', diff: 'userdiff', config: SBE },
    { label: 'the userdiff class and indentHeuristic', diff: 'userdiff', config: IH },
    { label: 'the blame class and suppressBlankEmpty', diff: 'blame', config: SBE },
  ] as const)('Given $label', ({ diff, config }) => {
    describe('When the gate runs', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given the none class', () => {
    describe('When a driver string key is valueless', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx(K1);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff: 'none' });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given the race order', () => {
    describe.each([
      {
        label: 'core.ignorecase before a valueless driver key',
        config: `${IC}${K1}`,
        key: 'core.ignorecase',
      },
      {
        label: 'a valueless driver key before core.ignorecase',
        config: `${K1}${IC}`,
        key: 'diff.foo.algorithm',
      },
    ])('When $label', ({ config, key }) => {
      it('Then the lower line is named', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'userdiff', order: 'race' }));

        // Assert
        expect(caught.data).toMatchObject({ key });
      });
    });

    describe('When a ui rename key precedes a valueless driver key', () => {
      it('Then diff.renames is named', async () => {
        // Arrange
        const ctx = await seededCtx(`${REN}${K1}`);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, { diff: 'ui' }));

        // Assert
        expect(caught.data).toMatchObject({ key: 'diff.renames' });
      });
    });
  });

  describe('Given the after-eager order', () => {
    describe('When a valueless driver key precedes core.ignorecase', () => {
      it('Then the eager refusal is named first', async () => {
        // Arrange
        const ctx = await seededCtx(`${K1}${IC}`);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() =>
          sut(ctx, { diff: 'userdiff', order: 'after-eager' }),
        );

        // Assert
        expect(caught.data).toMatchObject({ key: 'core.ignorecase' });
      });
    });

    describe('When only a driver key is bad', () => {
      it('Then the class finders refuse after the eager pass', async () => {
        // Arrange
        const ctx = await seededCtx(K1);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() =>
          sut(ctx, { diff: 'userdiff', order: 'after-eager' }),
        );

        // Assert
        expect(caught.data).toMatchObject({ key: 'diff.foo.algorithm' });
      });
    });
  });

  describe('Given a repository without a work tree', () => {
    const gate: DiffConfigGate = { diff: 'status', workTree: 'status', settingsFirst: true };

    describe.each([
      { label: 'core.ignorecase = maybe', config: IC },
      { label: 'core.packedGitLimit = abc', config: '[core]\n\tpackedGitLimit = abc\n' },
    ])('When $label', ({ config }) => {
      it('Then the missing work tree is named before the setting', async () => {
        // Arrange
        const ctx = withoutWorkTree(await seededCtx(config));
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, gate));

        // Assert
        expect(caught.data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'status' });
      });
    });

    describe('When core.bare is malformed', () => {
      it('Then setup refuses core.bare first', async () => {
        // Arrange
        const ctx = withoutWorkTree(await seededCtx('[core]\n\tbare = bogus\n'));
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, gate));

        // Assert
        expect(caught.data).toMatchObject({ key: 'core.bare' });
      });
    });
  });

  describe('Given a settings-first gate and a malformed core.packedGitLimit on a work tree', () => {
    describe('When the gate runs', () => {
      it('Then the setting is named', async () => {
        // Arrange
        const ctx = await seededCtx('[core]\n\tpackedGitLimit = abc\n');
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const caught = await catchTsgitError(() =>
          sut(ctx, { diff: 'status', workTree: 'status', settingsFirst: true }),
        );

        // Assert
        expect(caught.data).toMatchObject({ key: 'core.packedgitlimit' });
      });
    });
  });

  describe('Given the sequencer class', () => {
    const refusal = (ctx: Context, line: number) => ({
      code: 'CONFIG_MISSING_VALUE',
      key: 'commit.cleanup',
      source: `${ctx.layout.gitDir}/config`,
      line,
    });

    describe('When commit.cleanup is valueless', () => {
      it('Then it refuses with the key, source and line', async () => {
        // Arrange
        const ctx = await seededCtx(CLEANUP);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx, { diff: 'sequencer' }));

        // Assert
        expect(error.data).toEqual(refusal(ctx, 2));
      });
    });

    describe('When commit.cleanup has a value', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx('[commit]\n\tcleanup = strip\n');
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff: 'sequencer' });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });

    describe('When a valued commit.cleanup follows a valueless one', () => {
      it('Then it refuses on the valueless line', async () => {
        // Arrange
        const ctx = await seededCtx(`${CLEANUP}\tcleanup = strip\n`);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx, { diff: 'sequencer' }));

        // Assert
        expect(error.data).toEqual(refusal(ctx, 2));
      });
    });

    describe('When diff.renamelimit is not an integer', () => {
      it('Then it carries the basic class', async () => {
        // Arrange
        const ctx = await seededCtx(K4);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx, { diff: 'sequencer' }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'diff.renamelimit',
          source: `${ctx.layout.gitDir}/config`,
          value: 'abc',
          reason: 'invalid unit',
        });
      });
    });

    describe('When a bad diff.renamelimit sits above the valueless commit.cleanup', () => {
      it('Then diff.renamelimit is named', async () => {
        // Arrange
        const ctx = await seededCtx(`${K4}${CLEANUP}`);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx, { diff: 'sequencer' }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'diff.renamelimit',
          source: `${ctx.layout.gitDir}/config`,
          value: 'abc',
          reason: 'invalid unit',
        });
      });
    });

    describe('When a bad diff.renamelimit sits below the valueless commit.cleanup', () => {
      it('Then commit.cleanup is named', async () => {
        // Arrange
        const ctx = await seededCtx(`${CLEANUP}${K4}`);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx, { diff: 'sequencer' }));

        // Assert
        expect(error.data).toEqual(refusal(ctx, 2));
      });
    });
  });

  describe('Given a valueless commit.cleanup', () => {
    describe('When the basic class runs', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx(CLEANUP);
        const sut = assertOperationalRepositoryWithDiffConfig;

        // Act
        const result = sut(ctx, { diff: 'basic' });

        // Assert
        await expect(result).resolves.toBe(ctx.layout.workDir);
      });
    });
  });

  describe('Given a ui gate that refused diff.renames', () => {
    describe('When the shared operational gate runs on the same context', () => {
      it('Then it resolves because the refusal left the memo untouched', async () => {
        // Arrange
        const ctx = await seededCtx(REN);
        await catchTsgitError(() => assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'ui' }));
        const sut = assertOperationalRepository;

        // Act
        const result = sut(ctx);

        // Assert
        await expect(result).resolves.toBeDefined();
      });
    });
  });
});

describe('assertDiffConfigValid', () => {
  describe('Given core.ignorecase before diff.renames on the ui class', () => {
    describe('When assertDiffConfigValid runs', () => {
      it('Then diff.renames is named with no race against the eager config', async () => {
        // Arrange
        const ctx = await seededCtx(`${IC}${REN}`);
        const sut = assertDiffConfigValid;

        // Act
        const caught = await catchTsgitError(() => sut(ctx, 'ui'));

        // Assert
        expect(caught.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'diff.renames',
        });
      });
    });
  });

  describe('Given a clean config', () => {
    describe('When assertDiffConfigValid runs', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = await seededCtx('');
        const sut = assertDiffConfigValid;

        // Act
        const result = sut(ctx, 'basic');

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });
});
