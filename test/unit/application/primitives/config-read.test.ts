import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import {
  __resetConfigCacheForTests,
  assertValidAbbrevConfig,
  assertValidGcNumberConfig,
  assertValidPackIntConfig,
  type ConfigToken,
  findFirstInvalidAbbrev,
  findFirstInvalidAutoSetupMerge,
  findFirstInvalidBoolean,
  findFirstInvalidBooleanAt,
  findFirstInvalidBooleanInSection,
  findFirstInvalidCompression,
  findFirstInvalidDiffBinary,
  findFirstInvalidLogAllRefUpdates,
  findFirstInvalidPackInt,
  findFirstInvalidPushGpgSign,
  findFirstPromisorConfigRefusal,
  findFirstValuelessEntry,
  findFirstValuelessEntryAt,
  findFirstValuelessInSection,
  findInvalidGcNumber,
  findInvalidPushDefault,
  findLastInvalidBigFileThreshold,
  findLastInvalidDeltaBaseCacheLimit,
  findLastInvalidMaxTreeDepth,
  findLastInvalidPackedGitBound,
  type IniSection,
  invalidateConfigCache,
  memoizeGateVerdict,
  openConfigEpoch,
  parseGitBoolean,
  parseGitInt,
  parseIniSections,
  readConfig,
  readPromisorRemoteNames,
  tokenizeConfig,
  walkRemoteTable,
} from '../../../../src/application/primitives/config-read.js';
import {
  __resetSectionsCacheForTests,
  getAllConfigValues,
  getConfigValue,
  invalidateScopedConfigCache,
  readConfigSections,
} from '../../../../src/application/primitives/config-scoped-read.js';
import { assertValidBooleanConfig } from '../../../../src/application/primitives/internal/boolean-config-guard.js';
import { qualifyKey } from '../../../../src/application/primitives/internal/config-key.js';
import { assertOperationalRepository } from '../../../../src/application/primitives/internal/repo-state.js';
import { loadSparseMatcher } from '../../../../src/application/primitives/read-sparse-checkout.js';
import { parseConfigKey } from '../../../../src/domain/commands/config-key.js';
import { notADirectory, TsgitError } from '../../../../src/domain/error.js';
import type { FilePath } from '../../../../src/domain/objects/object-id.js';
import type { Context, RepositoryFormatRefusal } from '../../../../src/ports/context.js';
import { instrumentedContext } from './fixtures.js';

const seed = async (ctx: Context, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, content);
};

const seedHead = async (ctx: Context): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
};

const configStatCalls = (calls: ReadonlyArray<{ method: string; path: string }>): number =>
  calls.filter((c) => c.method === 'stat' && c.path.endsWith('/config')).length;

/** A context carrying a format-acceptance refusal — the repository config scope is dropped. */
const rejectedCtx = (
  ctx: Context,
  formatRefusal: RepositoryFormatRefusal = { kind: 'version', version: 99 },
): Context => ({ ...ctx, layout: { ...ctx.layout, formatRefusal } });

/** A context carrying an ownership-trust-gate refusal — the repository config scope is dropped. */
const untrustedCtx = (ctx: Context): Context => ({
  ...ctx,
  layout: { ...ctx.layout, untrusted: true },
});

/** A context carrying an implicit-bare trust-gate refusal — the repository config scope is dropped. */
const implicitBareCtx = (ctx: Context): Context => ({
  ...ctx,
  layout: { ...ctx.layout, implicitBare: true },
});

/**
 * Wraps `ctx.fs.readUtf8` to record every path it is called with, so a guard
 * that returns before any I/O can be asserted directly: "zero reads" rather
 * than "the result happens to look the same as an empty file".
 */
const withReadCounter = (ctx: Context): { readonly ctx: Context; readonly reads: string[] } => {
  const reads: string[] = [];
  const readUtf8 = async (path: string): Promise<string> => {
    reads.push(path);
    return ctx.fs.readUtf8(path);
  };
  return { ctx: { ...ctx, fs: { ...ctx.fs, readUtf8 } }, reads };
};

describe('primitives/config-read', () => {
  beforeEach(() => {
    __resetConfigCacheForTests();
  });

  // `readConfig` reads the LOCAL config file and nothing else, so an uncached
  // load is exactly one `readUtf8`. These counts assert the SHAPE — N per
  // fresh load, 0 on a cache hit, N again after invalidation — so naming the
  // number keeps the single-flight invariant legible rather than burying it
  // in a bare literal.
  const READS_PER_LOAD = 1;

  describe('Given missing .git/config', () => {
    describe('When readConfig', () => {
      it('Then returns empty parsed config', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result).toEqual({});
      });
    });
  });

  describe('Given a config with a [core] bare value', () => {
    describe('When readConfig', () => {
      it.each([
        { value: 'true', expected: true, label: 'parsed.core.bare is true' },
        { value: 'false', expected: false, label: 'parsed.core.bare is false' },
        { value: 'nope', expected: undefined, label: 'an unparseable boolean is absent' },
        { value: 'yes', expected: true, label: 'parsed.core.bare is true (yes truthy alias)' },
        { value: 'no', expected: false, label: 'parsed.core.bare is false (no falsy alias)' },
        { value: 'on', expected: true, label: 'parsed.core.bare is true (on truthy alias)' },
        { value: 'off', expected: false, label: 'parsed.core.bare is false (off falsy alias)' },
      ])('Then $label', async ({ value, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\nbare = ${value}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(expected);
      });
    });
  });

  describe('Given a config with a [core] logallrefupdates value', () => {
    describe('When readConfig', () => {
      it.each([
        { value: 'true', expected: true, label: 'logAllRefUpdates is true' },
        { value: 'false', expected: false, label: 'logAllRefUpdates is false' },
        { value: 'always', expected: 'always', label: "logAllRefUpdates is 'always'" },
        { value: 'ALWAYS', expected: 'always', label: 'matching is case-insensitive' },
      ])('Then $label', async ({ value, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  logallrefupdates = ${value}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.logAllRefUpdates).toBe(expected);
      });
    });
  });

  // Probed against git 2.55.0: valueless core.eol and core.eol= are silently unset (no refusal),
  // valueless core.safecrlf is true (add refuses), core.safecrlf= is false.
  describe('Given a config with a [core] autocrlf value', () => {
    describe('When readConfig', () => {
      it.each([
        { raw: 'true', expected: true },
        { raw: 'false', expected: false },
        { raw: 'input', expected: 'input' },
        { raw: 'INPUT', expected: 'input' },
        { raw: 'Input', expected: 'input' },
        { raw: '', expected: false },
        { raw: 'yes', expected: true },
        { raw: 'foo', expected: undefined },
      ])('Then autoCrlf for "$raw" is $expected', async ({ raw, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  autocrlf = ${raw}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.autoCrlf).toBe(expected);
      });

      it('Then a valueless autocrlf is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  autocrlf\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.autoCrlf).toBe(true);
      });
    });
  });

  describe('Given a config with a [core] safecrlf value', () => {
    describe('When readConfig', () => {
      it.each([
        { raw: 'true', expected: true },
        { raw: 'false', expected: false },
        { raw: 'warn', expected: 'warn' },
        { raw: 'WARN', expected: 'warn' },
        { raw: 'Warn', expected: 'warn' },
        { raw: '', expected: false },
        { raw: 'foo', expected: undefined },
      ])('Then safeCrlf for "$raw" is $expected', async ({ raw, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  safecrlf = ${raw}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.safeCrlf).toBe(expected);
      });

      it('Then a valueless safecrlf is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  safecrlf\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.safeCrlf).toBe(true);
      });
    });
  });

  describe('Given a config with a [core] eol value', () => {
    describe('When readConfig', () => {
      it.each([
        { raw: 'lf', expected: 'lf' },
        { raw: 'crlf', expected: 'crlf' },
        { raw: 'native', expected: 'native' },
        { raw: 'CRLF', expected: 'crlf' },
        { raw: 'Native', expected: 'native' },
        { raw: 'LF', expected: 'lf' },
        { raw: '', expected: undefined },
        { raw: 'foo', expected: undefined },
        { raw: 'true', expected: undefined },
      ])('Then eol for "$raw" is $expected', async ({ raw, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  eol = ${raw}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.eol).toBe(expected);
      });

      it('Then a valueless eol is absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  eol\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.eol).toBeUndefined();
      });
    });
  });

  describe('Given a config with a [core] untrackedcache value', () => {
    describe('When readConfig', () => {
      it.each([
        { title: 'true', body: 'untrackedCache = true', expected: true },
        { title: 'false', body: 'untrackedCache = false', expected: false },
        { title: 'yes', body: 'untrackedCache = yes', expected: true },
        { title: 'keep', body: 'untrackedCache = keep', expected: undefined },
        { title: 'bogus', body: 'untrackedCache = bogus', expected: undefined },
        { title: 'valueless', body: 'untrackedCache', expected: undefined },
        {
          title: 'false then keep',
          body: 'untrackedCache = false\n  untrackedCache = keep',
          expected: undefined,
        },
        {
          title: 'keep then false',
          body: 'untrackedCache = keep\n  untrackedCache = false',
          expected: false,
        },
        {
          title: 'true then false',
          body: 'untrackedCache = true\n  untrackedCache = false',
          expected: false,
        },
        {
          title: 'false then valueless',
          body: 'untrackedCache = false\n  untrackedCache',
          expected: undefined,
        },
      ])('Then untrackedCache for $title is $expected', async ({ body, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  ${body}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.untrackedCache).toBe(expected);
      });
    });
  });

  describe('Given a config with core.eol = crlf followed by a later core.eol line', () => {
    describe('When readConfig', () => {
      it.each([
        { title: 'an unrecognised value', line: 'eol = foo' },
        { title: 'an empty value', line: 'eol =' },
        { title: 'a valueless key', line: 'eol' },
      ])('Then $title resets eol to absent, as git sets EOL_UNSET', async ({ line }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  eol = crlf\n  ${line}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect('eol' in (result.core ?? {})).toBe(false);
      });

      it('Then a later recognised value wins', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  eol = crlf\n  eol = lf\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.eol).toBe('lf');
      });
    });
  });

  describe('Given a config setting the comment string', () => {
    describe('When readConfig', () => {
      it.each([
        { title: 'core.commentChar', lines: 'commentChar = %', expected: '%' },
        { title: 'core.commentString', lines: 'commentString = %', expected: '%' },
        { title: 'a string of two characters', lines: 'commentString = //', expected: '//' },
        {
          title: 'commentString after commentChar',
          lines: 'commentChar = %\n  commentString = //',
          expected: '//',
        },
        {
          title: 'commentChar after commentString',
          lines: 'commentString = //\n  commentChar = %',
          expected: '%',
        },
      ])('Then $title is the comment string', async ({ lines, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  ${lines}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.commentString).toBe(expected);
      });
    });
  });

  describe('Given a config with core.commentChar = ";" followed by a later comment line', () => {
    describe('When readConfig', () => {
      it.each([
        { title: 'auto', line: 'commentChar = auto' },
        { title: 'AUTO', line: 'commentString = AUTO' },
        { title: 'an empty value', line: 'commentString =' },
        { title: 'a valueless key', line: 'commentChar' },
      ])('Then $title leaves no comment string', async ({ line }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n  commentChar = ";"\n  ${line}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect('commentString' in (result.core ?? {})).toBe(false);
      });
    });
  });

  describe('Given a config without logallrefupdates', () => {
    describe('When readConfig', () => {
      it('Then core has no logAllRefUpdates key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — strict shape: no `logAllRefUpdates` key is emitted at all,
        // not even as an explicit `undefined`.
        expect(result.core).toStrictEqual({ bare: true });
      });
    });
  });

  describe('Given a [core] key that must not promote core into existence, When readConfig', () => {
    it.each([
      {
        config: '[core]\n  whitespace = always\n',
        label: 'an unrecognised key (whitespace is a real git key tsgit ignores)',
      },
      {
        config: '[core]\n  bareX\n',
        label: 'an unrecognized valueless key (bareX, not consumed by the [core] merge)',
      },
      {
        config: '[core]\n  excludesfile\n',
        label: 'a string-typed key as a valueless entry (excludesfile skipped)',
      },
      {
        config: '[core]\n  whitespace = 512m\n',
        label:
          'an unrecognised key whose value parses as a valid unsigned-size (bigFileThreshold key-dispatch guard)',
      },
    ])('Then core stays undefined ($label)', async ({ config }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, config);

      // Act
      const result = await readConfig(ctx);

      // Assert
      expect(result.core).toBeUndefined();
    });
  });

  describe('Given only logallrefupdates in [core]', () => {
    describe('When readConfig', () => {
      it('Then core is emitted with that field', async () => {
        // Arrange — guards the finalize() arm that now also checks logAllRefUpdates.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  logallrefupdates = always\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual({ logAllRefUpdates: 'always' });
      });
    });
  });

  describe('Given [core] hooksPath set', () => {
    describe('When readConfig', () => {
      it('Then parsed.core.hooksPath carries the value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  hooksPath = /opt/githooks\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.hooksPath).toBe('/opt/githooks');
      });
    });
  });

  describe('Given [core] HooksPath in mixed case', () => {
    describe('When readConfig', () => {
      it('Then the key match is case-insensitive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  HooksPath = .husky\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.hooksPath).toBe('.husky');
      });
    });
  });

  describe('Given only hooksPath in [core]', () => {
    describe('When readConfig', () => {
      it('Then core is emitted with that field', async () => {
        // Arrange — guards the finalize() arm that now also checks hooksPath.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  hooksPath = /opt/githooks\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual({ hooksPath: '/opt/githooks' });
      });
    });
  });

  describe('Given [core] notesRef set', () => {
    describe('When readConfig', () => {
      it('Then parsed.core.notesRef carries the value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  notesRef = refs/notes/custom\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.notesRef).toBe('refs/notes/custom');
      });
    });
  });

  describe('Given [core] notesref in lowercase', () => {
    describe('When readConfig', () => {
      it('Then key match is case-insensitive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  notesref = refs/notes/custom\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.notesRef).toBe('refs/notes/custom');
      });
    });
  });

  describe('Given a config with [user] name and email', () => {
    describe('When readConfig', () => {
      it('Then parsed.user is populated', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n  name = Ada Lovelace\n  email = ada@example.com\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.user?.name).toBe('Ada Lovelace');
        expect(result.user?.email).toBe('ada@example.com');
      });
    });
  });

  describe('Given a config that must not populate [user], When readConfig', () => {
    it.each([
      { config: '[user]\n  name = Solo\n', label: 'name only (email required too)' },
      { config: '[user]\n  email = ada@example.com\n', label: 'email only (name required too)' },
      {
        config: '[foo]\n  name = X\n  email = e@x.com\n',
        label: 'name and email under a non-user section',
      },
      {
        config: '[user "sub"]\n  name = X\n  email = e@x.com\n',
        label: 'name and email under a subsectioned [user "sub"]',
      },
      {
        config: '[user]\n  name = N\n  bogus = B\n',
        label: 'name and an unrecognized key (not treated as email)',
      },
    ])('Then parsed.user is undefined ($label)', async ({ config }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, config);

      // Act
      const result = await readConfig(ctx);

      // Assert
      expect(result.user).toBeUndefined();
    });
  });

  describe('Given a config with [user] signingKey', () => {
    describe('When readConfig', () => {
      it('Then user.signingKey is the configured value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n  signingKey = ABCD1234\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.user?.signingKey).toBe('ABCD1234');
      });
    });
  });

  describe('Given [user] signingKey with no name/email', () => {
    describe('When readConfig', () => {
      it('Then user has exactly the signingKey key with no name/email keys', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n  signingKey = ABCD1234\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — strict key set: name/email must be absent, not present-and-undefined
        expect(result.user).toStrictEqual({ signingKey: 'ABCD1234' });
      });
    });
  });

  describe('Given [user] name and email but no signingKey', () => {
    describe('When readConfig', () => {
      it('Then user has exactly the name and email keys with no signingKey key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n  name = Ada Lovelace\n  email = ada@example.com\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — strict key set: signingKey must be absent, not present-and-undefined
        expect(result.user).toStrictEqual({ name: 'Ada Lovelace', email: 'ada@example.com' });
      });
    });
  });

  describe('Given a [remote "origin"] section with url', () => {
    describe('When readConfig', () => {
      it('Then parsed.remote.get("origin")?.url is set', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = https://example.com/r.git\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toBe('https://example.com/r.git');
      });
    });
  });

  describe('Given a [REMOTE "origin"] section spelled in upper case', () => {
    describe('When readConfig', () => {
      it('Then the remote still resolves, because section names are case-insensitive', async () => {
        // Arrange — git matches section names case-insensitively. This is the
        // SUBSECTIONED dispatch path, distinct from the subsectionless one.
        const ctx = createMemoryContext();
        await seed(ctx, '[REMOTE "origin"]\n  url = https://example.com/r.git\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toBe('https://example.com/r.git');
      });
    });
  });

  describe('Given a [remote "Origin"] section whose SUBsection is upper case', () => {
    describe('When readConfig', () => {
      it('Then it resolves under "Origin", because subsection names stay case-sensitive', async () => {
        // Arrange — the companion to the case above: git lower-cases the
        // section name but preserves the subsection verbatim, so the two must
        // not collapse onto one another.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "Origin"]\n  url = https://example.com/r.git\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('Origin')?.url).toBe('https://example.com/r.git');
        expect(result.remote?.get('origin')).toBeUndefined();
      });
    });
  });

  describe('Given a [remote "origin"] section with multiple fetch lines', () => {
    describe('When readConfig', () => {
      it('Then all fetch refspecs are collected in order', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[remote "origin"]\n  url = https://example.com/r.git\n  fetch = +refs/heads/*:refs/remotes/origin/*\n  fetch = +refs/tags/*:refs/tags/*\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.fetch).toEqual([
          '+refs/heads/*:refs/remotes/origin/*',
          '+refs/tags/*:refs/tags/*',
        ]);
      });
    });
  });

  describe('Given a [branch "main"] section with remote and merge', () => {
    describe('When readConfig', () => {
      it('Then parsed.branch.get("main") populated', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  remote = origin\n  merge = refs/heads/main\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.remote).toBe('origin');
        expect(result.branch?.get('main')?.merge).toBe('refs/heads/main');
      });
    });
  });

  describe('Given a [branch "main"] merge key set twice, across two sections', () => {
    describe('When readConfig', () => {
      it('Then merges keeps every value in config order and merge the first, the upstream', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[branch "main"]\n  merge = refs/heads/a\n[branch "main"]\n  merge = refs/heads/b\n',
        );
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.branch?.get('main')?.merges).toEqual(['refs/heads/a', 'refs/heads/b']);
        expect(result.branch?.get('main')?.merge).toBe('refs/heads/a');
      });
    });
  });

  describe('Given a [branch "main"] section with pushRemote', () => {
    describe('When readConfig', () => {
      it('Then parsed.branch.get("main").pushRemote is set', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  remote = origin\n  pushRemote = upstream\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.pushRemote).toBe('upstream');
      });
    });
  });

  describe('Given a [branch "main"] section with pushRemote in a different case', () => {
    describe('When readConfig', () => {
      it('Then the PUSHREMOTE key is matched case-insensitively', async () => {
        // Arrange — git config keys are case-insensitive; `PUSHREMOTE` must fold to `pushremote`.
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  PUSHREMOTE = upstream\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.pushRemote).toBe('upstream');
      });
    });
  });

  describe('Given a [branch "main"] section without pushRemote', () => {
    describe('When readConfig', () => {
      it('Then parsed.branch.get("main").pushRemote is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  remote = origin\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.pushRemote).toBeUndefined();
      });
    });
  });

  describe('Given a [branch "main"] section with an unrelated key', () => {
    describe('When readConfig', () => {
      it('Then pushRemote stays undefined (only remote/merge/pushRemote are read)', async () => {
        // Arrange — `foo` is none of remote/merge/pushRemote, so it must never set pushRemote.
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  foo = bar\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.pushRemote).toBeUndefined();
      });
    });
  });

  describe('Given a [branch "main"] section with a valueless pushRemote key', () => {
    describe('When readConfig', () => {
      it('Then pushRemote is skipped (valueless key treated as absent)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  pushRemote\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.pushRemote).toBeUndefined();
      });
    });
  });

  describe('Given a [submodule "libs/a"] section with url, active and update', () => {
    describe('When readConfig', () => {
      it('Then parsed.submodule.get("libs/a") is populated', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[submodule "libs/a"]\n  active = true\n  url = ../a\n  update = rebase\n  ignore = dirty\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.submodule?.get('libs/a')?.url).toBe('../a');
        expect(result.submodule?.get('libs/a')?.active).toBe(true);
        expect(result.submodule?.get('libs/a')?.update).toBe('rebase');
      });
    });
  });

  describe('Given two [submodule "libs/a"] sections carrying different keys', () => {
    describe('When readConfig', () => {
      it('Then the later block accumulates onto the earlier one (url and active both survive)', async () => {
        // Arrange — git merges repeated same-name blocks; keys accumulate.
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[submodule "libs/a"]\n  url = ../a\n[submodule "libs/a"]\n  active = true\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert — url from the first block is not clobbered by the second.
        expect(result.submodule?.get('libs/a')?.url).toBe('../a');
        expect(result.submodule?.get('libs/a')?.active).toBe(true);
      });
    });
  });

  describe('Given a config with no submodule section', () => {
    describe('When readConfig', () => {
      it('Then parsed.submodule is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.submodule).toBeUndefined();
      });
    });
  });

  describe('Given a [merge "custom"] section with name, driver and recursive', () => {
    describe('When readConfig', () => {
      it('Then parsed.merge.get("custom") is populated', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[merge "custom"]\n  name = my driver\n  driver = run %O %A %B\n  recursive = binary\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.merge?.get('custom')?.name).toBe('my driver');
        expect(result.merge?.get('custom')?.driver).toBe('run %O %A %B');
        expect(result.merge?.get('custom')?.recursive).toBe('binary');
      });
    });
  });

  describe('Given two [merge "<name>"] sections', () => {
    describe('When readConfig', () => {
      it('Then each driver is parsed independently', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[merge "a"]\n  driver = tool-a\n[merge "b"]\n  driver = tool-b\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.merge?.get('a')?.driver).toBe('tool-a');
        expect(result.merge?.get('b')?.driver).toBe('tool-b');
      });
    });
  });

  describe('Given two [merge "custom"] sections carrying different keys', () => {
    describe('When readConfig', () => {
      it('Then the later block accumulates onto the earlier one (name and driver both survive)', async () => {
        // Arrange — git merges repeated same-name blocks; keys accumulate.
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[merge "custom"]\n  name = my driver\n[merge "custom"]\n  driver = tool\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert — name from the first block is not clobbered by the second.
        expect(result.merge?.get('custom')?.name).toBe('my driver');
        expect(result.merge?.get('custom')?.driver).toBe('tool');
      });
    });
  });

  describe('Given a [merge "custom"] section with only a driver', () => {
    describe('When readConfig', () => {
      it('Then name and recursive are undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[merge "custom"]\n  driver = tool\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.merge?.get('custom')?.driver).toBe('tool');
        expect(result.merge?.get('custom')?.name).toBeUndefined();
        expect(result.merge?.get('custom')?.recursive).toBeUndefined();
      });
    });
  });

  describe('Given a [merge "custom"] section with an unrelated key', () => {
    describe('When readConfig', () => {
      it('Then recursive stays undefined (an unrelated key sets neither name, driver nor recursive)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[merge "custom"]\n  name = drv\n  unrelated = binary\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — the recursive branch must only fire for a `recursive` key.
        expect(result.merge?.get('custom')?.name).toBe('drv');
        expect(result.merge?.get('custom')?.recursive).toBeUndefined();
      });
    });
  });

  describe('Given a subsectionless [merge] section', () => {
    describe('When readConfig', () => {
      it('Then it is ignored', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[merge]\n  driver = tool\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.merge).toBeUndefined();
      });
    });
  });

  describe('Given a config with no merge section', () => {
    describe('When readConfig', () => {
      it('Then parsed.merge is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.merge).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "upper"] section with textconv', () => {
    describe('When readConfig', () => {
      it('Then parsed.diff.get("upper").textconv is the command string', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "upper"]\n\ttextconv = up\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('upper')?.textconv).toBe('up');
        expect(result.diff?.get('upper')?.cachetextconv).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "upper"] section with an unrelated key', () => {
    describe('When readConfig', () => {
      it('Then cachetextconv and binary stay undefined (an unrelated key is read as neither)', async () => {
        // Arrange — `unrelated`'s value ('true') deliberately parses under BOTH
        // the cachetextconv and binary boolean grammars, so a dispatch that
        // stopped discriminating on the key name would set one of them from it.
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "upper"]\n\ttextconv = up\n\tunrelated = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — the cachetextconv/binary branches must only fire for their own key.
        expect(result.diff?.get('upper')?.textconv).toBe('up');
        expect(result.diff?.get('upper')?.cachetextconv).toBeUndefined();
        expect(result.diff?.get('upper')?.binary).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "upper"] section whose wordRegex holds the name of an algorithm', () => {
    describe('When readConfig', () => {
      it('Then no algorithm is set', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "upper"]\n\tbinary = true\n\twordRegex = patience\n');
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.diff?.get('upper')).toEqual({ binary: true });
      });
    });
  });

  describe('Given a [diff "upper"] section with textconv and cachetextconv=true', () => {
    describe('When readConfig', () => {
      it('Then parsed.diff.get("upper") has both textconv and cachetextconv true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "upper"]\n\ttextconv = up\n\tcachetextconv = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('upper')?.textconv).toBe('up');
        expect(result.diff?.get('upper')?.cachetextconv).toBe(true);
      });
    });
  });

  describe('Given a [diff "upper"] section with valueless cachetextconv (git NULL)', () => {
    describe('When readConfig', () => {
      it('Then cachetextconv is true (git NULL boolean-true semantics)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "upper"]\n\ttextconv = up\n\tcachetextconv\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('upper')?.cachetextconv).toBe(true);
      });
    });
  });

  describe('Given a [diff "custom"] section with binary=true', () => {
    describe('When readConfig', () => {
      it('Then parsed.diff.get("custom").binary is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "custom"]\n\tbinary = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('custom')?.binary).toBe(true);
      });
    });
  });

  describe('Given a [diff "custom"] section with binary=false', () => {
    describe('When readConfig', () => {
      it('Then parsed.diff.get("custom").binary is false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "custom"]\n\tbinary = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('custom')?.binary).toBe(false);
      });
    });
  });

  describe('Given a [diff "custom"] section with a malformed binary value', () => {
    describe('When readConfig', () => {
      it('Then binary stays undefined (the malformed value is silently skipped)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "custom"]\n\tbinary = maybe\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('custom')?.binary).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "custom"] section with binary=auto (any case)', () => {
    describe('When readConfig', () => {
      it.each([
        { value: 'auto', label: 'lower-case' },
        { value: 'Auto', label: 'mixed-case' },
        { value: 'AUTO', label: 'upper-case' },
      ])('Then binary is undefined ($label)', async ({ value }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[diff "custom"]\n\tbinary = ${value}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('custom')?.binary).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "custom"] section setting binary=true then binary=auto', () => {
    describe('When readConfig', () => {
      it('Then the later auto RESETS binary to undefined (auto is not just another accepted value)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "custom"]\n\tbinary = true\n[diff "custom"]\n\tbinary = auto\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('custom')?.binary).toBeUndefined();
      });
    });
  });

  describe('Given a [diff "custom"] section setting binary=true then an unparseable binary value', () => {
    describe('When readConfig', () => {
      it('Then the earlier true survives (an unparseable non-auto value is silently skipped, not a reset)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "custom"]\n\tbinary = true\n[diff "custom"]\n\tbinary = maybe\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('custom')?.binary).toBe(true);
      });
    });
  });

  describe('Given two [diff "<name>"] sections', () => {
    describe('When readConfig', () => {
      it('Then each diff driver is parsed independently', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff "a"]\n\ttextconv = tool-a\n[diff "b"]\n\ttextconv = tool-b\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff?.get('a')?.textconv).toBe('tool-a');
        expect(result.diff?.get('b')?.textconv).toBe('tool-b');
      });
    });
  });

  describe('Given two [diff "upper"] sections carrying different keys', () => {
    describe('When readConfig', () => {
      it('Then the later block accumulates onto the earlier one (textconv and cachetextconv both survive)', async () => {
        // Arrange — git merges repeated same-name blocks; keys accumulate.
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[diff "upper"]\n\ttextconv = up\n[diff "upper"]\n\tcachetextconv = true\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert — textconv from the first block is not clobbered by the second.
        expect(result.diff?.get('upper')?.textconv).toBe('up');
        expect(result.diff?.get('upper')?.cachetextconv).toBe(true);
      });
    });
  });

  describe('Given a config with no diff section', () => {
    describe('When readConfig', () => {
      it('Then parsed.diff is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff).toBeUndefined();
      });
    });
  });

  describe('Given a subsectionless [diff] section', () => {
    describe('When readConfig', () => {
      it('Then it is ignored and diff remains undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[diff]\n\ttextconv = up\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.diff).toBeUndefined();
      });
    });
  });

  describe('Given a [filter "myf"] section with clean and smudge', () => {
    describe('When readConfig', () => {
      it('Then parsed.filter.get("myf") has clean and smudge', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[filter "myf"]\n\tclean = up\n\tsmudge = down\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter?.get('myf')?.clean).toBe('up');
        expect(result.filter?.get('myf')?.smudge).toBe('down');
        expect(result.filter?.get('myf')?.process).toBeUndefined();
        expect(result.filter?.get('myf')?.required).toBeUndefined();
      });
    });
  });

  describe('Given a [filter "myf"] section with clean only', () => {
    describe('When readConfig', () => {
      it('Then smudge is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[filter "myf"]\n\tclean = up\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter?.get('myf')?.clean).toBe('up');
        expect(result.filter?.get('myf')?.smudge).toBeUndefined();
      });
    });
  });

  describe('Given a [filter "myf"] section with an unrelated key', () => {
    describe('When readConfig', () => {
      it('Then process stays undefined (an unrelated key is not read as process)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[filter "myf"]\n\tclean = up\n\tunrelated = pr\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — the process branch must only fire for a `process` key.
        expect(result.filter?.get('myf')?.clean).toBe('up');
        expect(result.filter?.get('myf')?.process).toBeUndefined();
      });
    });
  });

  describe('Given a [filter "f"] section with valueless required (git NULL)', () => {
    describe('When readConfig', () => {
      it('Then required is true (git NULL boolean-true semantics)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[filter "f"]\n\tclean = up\n\trequired\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter?.get('f')?.required).toBe(true);
      });
    });
  });

  describe('Given a [filter "f"] section with all four keys', () => {
    describe('When readConfig', () => {
      it('Then all four keys are parsed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[filter "f"]\n\tclean = cl\n\tsmudge = sm\n\tprocess = pr\n\trequired = true\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter?.get('f')?.clean).toBe('cl');
        expect(result.filter?.get('f')?.smudge).toBe('sm');
        expect(result.filter?.get('f')?.process).toBe('pr');
        expect(result.filter?.get('f')?.required).toBe(true);
      });
    });
  });

  describe('Given two [filter "<name>"] sections', () => {
    describe('When readConfig', () => {
      it('Then each filter driver is parsed independently', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[filter "a"]\n\tclean = tool-a\n[filter "b"]\n\tsmudge = tool-b\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter?.get('a')?.clean).toBe('tool-a');
        expect(result.filter?.get('b')?.smudge).toBe('tool-b');
      });
    });
  });

  describe('Given two [filter "myf"] sections carrying different keys', () => {
    describe('When readConfig', () => {
      it('Then the later block accumulates onto the earlier one (clean and smudge both survive)', async () => {
        // Arrange — git merges repeated same-name blocks; keys accumulate.
        const ctx = createMemoryContext();
        await seed(ctx, '[filter "myf"]\n\tclean = cl\n[filter "myf"]\n\tsmudge = sm\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — clean from the first block is not clobbered by the second.
        expect(result.filter?.get('myf')?.clean).toBe('cl');
        expect(result.filter?.get('myf')?.smudge).toBe('sm');
      });
    });
  });

  describe('Given a config with no filter section', () => {
    describe('When readConfig', () => {
      it('Then parsed.filter is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter).toBeUndefined();
      });
    });
  });

  describe('Given a subsectionless [filter] section', () => {
    describe('When readConfig', () => {
      it('Then it is ignored and filter remains undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[filter]\n\tclean = up\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.filter).toBeUndefined();
      });
    });
  });

  describe('Given a config with # comments and ; comments', () => {
    describe('When readConfig', () => {
      it('Then comments are skipped', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '# top comment\n; another comment\n[core]\n  bare = true # trailing\n  ; another\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert — comments do not leak into values; bare is still parsed.
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given a config with a malformed line outside any section', () => {
    describe('When readConfig', () => {
      it('Then the line is ignored (lenient parser)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, 'orphan = value\n[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given a config with continuation (line ending in backslash)', () => {
    describe('When readConfig', () => {
      it('Then the next line is concatenated with its leading whitespace preserved', async () => {
        // Arrange — Git supports backslash line continuation; the continuation
        // line's leading whitespace is interior to the value and survives.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = https://example.com/\\\n    really-long.git\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toBe('https://example.com/    really-long.git');
      });
    });
  });

  describe('Given a config with section names containing dot (e.g. core.subsection)', () => {
    describe('When readConfig', () => {
      it('Then unknown sections are ignored', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[unknown]\n  key = value\n[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given two consecutive readConfig calls', () => {
    describe('When called', () => {
      it('Then second hits cache (fs.readUtf8 invoked once)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        await readConfig(ctx);

        // Assert — only one underlying scope walk.
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD);
      });
    });
  });

  describe('Given several readConfig calls fired within the same synchronous turn (the shape assertEagerConfigValid/assertDiscoveryBooleansValid fan out via Promise.all)', () => {
    describe('When they all resolve', () => {
      it('Then only one fs.stat call is made — the concurrent calls share one in-flight stat', async () => {
        // Arrange — a per-read stat is unavoidable (it is what detects an
        // external rewrite past invalidateConfigCache), but N calls started
        // before the first stat settles must not each pay their own.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        const statSpy = vi.spyOn(ctx.fs, 'stat');

        // Act
        await Promise.all([readConfig(ctx), readConfig(ctx), readConfig(ctx), readConfig(ctx)]);

        // Assert
        expect(statSpy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given two readConfig calls separated by a settled turn', () => {
    describe('When the config file changes in between', () => {
      it('Then the second call still pays its own stat and observes the new content — coalescing never skips staleness detection', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        const statSpy = vi.spyOn(ctx.fs, 'stat');

        // Act
        const first = await readConfig(ctx);
        await seed(ctx, '[core]\n  bare = false\n');
        const second = await readConfig(ctx);

        // Assert
        expect(first.core?.bare).toBe(true);
        expect(second.core?.bare).toBe(false);
        expect(statSpy).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('Given the coalesced stat rejects with an error the caller already catches', () => {
    describe('When one macrotask has passed', () => {
      it('Then no unhandledRejection is ever raised — the .finally()-derived promise is marked handled independently of the caller', async () => {
        // Arrange — a non-FILE_NOT_FOUND stat failure (configMtimeKey only
        // tolerates that one code) propagates through the in-flight memo's
        // own `.finally()`, which returns a SEPARATE promise from the one
        // the caller awaits; that separate promise needs its own handler or
        // it surfaces as an unhandled rejection independent of the caller's.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        vi.spyOn(ctx.fs, 'stat').mockRejectedValueOnce(
          notADirectory(`${ctx.layout.gitDir}/config`),
        );
        let unhandled = false;
        const onUnhandledRejection = (): void => {
          unhandled = true;
        };
        process.on('unhandledRejection', onUnhandledRejection);

        try {
          // Act
          const caught = await readConfig(ctx).catch((err: unknown) => err);
          await new Promise((resolve) => setTimeout(resolve, 0));

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
          expect(unhandled).toBe(false);
        } finally {
          process.removeListener('unhandledRejection', onUnhandledRejection);
        }
      });
    });
  });

  describe('Given a config that was missing on first call', () => {
    describe('When readConfig is called twice', () => {
      it('Then second call also hits cache', async () => {
        // Arrange — even an empty parsed config is cached so we don't re-stat per call.
        const ctx = createMemoryContext();
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        await readConfig(ctx);

        // Assert
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD);
      });
    });
  });

  describe('Given a config with [user] containing whitespace + tabs', () => {
    describe('When readConfig', () => {
      it('Then values are trimmed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n\tname\t=\tBob\t\n\temail\t=\tbob@x.com\t\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.user?.name).toBe('Bob');
        expect(result.user?.email).toBe('bob@x.com');
      });
    });
  });

  describe('Given a [remote] section without subsection (no quotes)', () => {
    describe('When readConfig', () => {
      it('Then it is ignored', async () => {
        // Arrange — `[remote]` without a name is meaningless.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote]\n  url = https://example.com/r.git\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote).toBeUndefined();
      });
    });
  });

  describe('Given two [remote "origin"] sections', () => {
    describe('When readConfig', () => {
      it('Then later url overrides earlier and fetch lines accumulate across sections', async () => {
        // Arrange — accumulator semantics across multiple sections of the same name.
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[remote "origin"]\n  url = https://first.example/r.git\n  fetch = +a:b\n[remote "origin"]\n  url = https://second.example/r.git\n  fetch = +c:d\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toBe('https://second.example/r.git');
        expect(result.remote?.get('origin')?.fetch).toEqual(['+a:b', '+c:d']);
      });

      it('Then push lines accumulate across sections too', async () => {
        // Arrange — the push twin of the fetch accumulator above: the second
        // section must extend the first section's list, not replace it.
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[remote "origin"]\n  url = https://example.com/r.git\n  push = refs/heads/main:refs/heads/main\n[remote "origin"]\n  push = refs/heads/dev:refs/heads/dev\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.push).toEqual([
          'refs/heads/main:refs/heads/main',
          'refs/heads/dev:refs/heads/dev',
        ]);
      });
    });
  });

  describe('Given a [remote "origin"] section carrying no push line', () => {
    describe('When readConfig', () => {
      it('Then push is absent rather than an empty list', async () => {
        // Arrange — `git config --get-all remote.origin.push` answers nothing
        // here, so the structured reading carries no push field at all.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = https://example.com/r.git\n  fetch = +a:b\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.push).toBeUndefined();
        expect(result.remote?.get('origin')?.fetch).toEqual(['+a:b']);
      });
    });
  });

  describe('Given two [branch "main"] sections', () => {
    describe('When readConfig', () => {
      it('Then the later remote wins and the first merge stays the upstream', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[branch "main"]\n  remote = a\n  merge = refs/heads/x\n[branch "main"]\n  remote = b\n  merge = refs/heads/y\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.remote).toBe('b');
        expect(result.branch?.get('main')?.merge).toBe('refs/heads/x');
      });
    });
  });

  describe('Given a [remote "X"] without url but with fetch', () => {
    describe('When readConfig', () => {
      it('Then the entry is present with only fetch (no url)', async () => {
        // Arrange — accumulator must not synthesize a url when none is given.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "x"]\n  fetch = +a:b\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('x')?.url).toBeUndefined();
        expect(result.remote?.get('x')?.fetch).toEqual(['+a:b']);
      });
    });
  });

  describe('Given a section header without closing bracket', () => {
    describe('When readConfig', () => {
      it('Then it refuses with CONFIG_PARSE_ERROR on line 1 like git', async () => {
        // Arrange — `[core` has no closing `]`; git refuses the whole file
        // (bad config line 1) rather than skipping the malformed header.
        const ctx = createMemoryContext();
        await seed(ctx, '[core\n  bare = true\n[user]\n  name = X\n  email = x@y.com\n');

        // Act + Assert
        try {
          await readConfig(ctx);
          expect.unreachable('readConfig must refuse an unclosed section header');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          if (err.data.code === 'CONFIG_PARSE_ERROR') {
            expect(err.data.line).toBe(1);
            expect(err.data.source).toBe(`${ctx.layout.gitDir}/config`);
          }
        }
      });
    });
  });

  describe('Given an inline comment after a value', () => {
    describe('When readConfig', () => {
      it('Then the comment is stripped from the value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = https://example.com/r.git # trailing\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toBe('https://example.com/r.git');
      });
    });
  });

  describe('Given a value containing a quoted `#`', () => {
    describe('When readConfig', () => {
      it('Then the `#` inside the quotes is preserved', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = "https://example.com/r#frag.git"\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toContain('#frag');
      });
    });
  });

  describe('Given a cached config and an explicit cache reset on the same context', () => {
    describe('When readConfig is called again', () => {
      it('Then the file is re-read', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        __resetConfigCacheForTests();
        await readConfig(ctx);

        // Assert — reset replaces the WeakMap, so the second call misses the cache.
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD * 2);
      });
    });
  });

  describe('Given fs.readUtf8 rejects with a non-TsgitError', () => {
    describe('When readConfig', () => {
      it('Then the error is rethrown', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const boom = new Error('disk on fire');
        vi.spyOn(ctx.fs, 'readUtf8').mockRejectedValue(boom);

        // Act
        let caught: unknown;
        try {
          await readConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(boom);
      });
    });
  });

  describe('Given fs.readUtf8 rejects with a TsgitError that is not FILE_NOT_FOUND', () => {
    describe('When readConfig', () => {
      it('Then the error is rethrown', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const denied = new TsgitError({ code: 'PERMISSION_DENIED', path: '/x/config' });
        vi.spyOn(ctx.fs, 'readUtf8').mockRejectedValue(denied);

        // Act
        let caught: unknown;
        try {
          await readConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert — only FILE_NOT_FOUND is swallowed; other codes propagate.
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: '/x/config',
        });
      });
    });
  });

  describe('Given a section header line preceded by leading whitespace', () => {
    describe('When readConfig', () => {
      it('Then the header is recognized after trimming', async () => {
        // Arrange — stripInlineComment(line) must be trimmed before header parsing.
        const ctx = createMemoryContext();
        await seed(ctx, '  [core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given a continuation line with no leading whitespace but internal spaces', () => {
    describe('When readConfig', () => {
      it('Then only leading whitespace would be stripped (internal spaces kept)', async () => {
        // Arrange — continuation join uses /^\s+/, so internal spaces survive.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = ab\\\ncd ef.git\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('origin')?.url).toBe('abcd ef.git');
      });
    });
  });

  describe('Given a config whose final line ends with a backslash continuation', () => {
    describe('When readConfig', () => {
      it('Then the leftover pending content is still flushed', async () => {
        // Arrange — no trailing newline; the last physical line ends with `\`.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\\');

        // Act
        const result = await readConfig(ctx);

        // Assert — pending must be pushed at EOF or `bare` is lost.
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given a `;` inline comment after a value', () => {
    describe('When readConfig', () => {
      it('Then the comment is stripped from the value', async () => {
        // Arrange — indexOfUnquoted must search for `;` as well as `#`.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true ; trailing semicolon comment\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given a value with both `#` and `;` inline comments', () => {
    describe('When readConfig', () => {
      it('Then the value is cut at the earliest comment marker', async () => {
        // Arrange — `#` appears before `;`; Math.min picks the `#` position.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true # hash ; semi\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — cutting at `;` instead would leave `true # hash` (unparseable → false).
        expect(result.core?.bare).toBe(true);
      });
    });
  });

  describe('Given a header missing `[` but ending with `]`', () => {
    describe('When readConfig', () => {
      it('Then it throws CONFIG_PARSE_ERROR (junk no-`=` line refused)', async () => {
        // Arrange — `.core]` starts with `.` so the valueless-key grammar refuses
        // it; git emits `bad config line 1 in file F` for the same input.
        const ctx = createMemoryContext();
        await seed(ctx, '.core]\n  bare = true\n');

        // Act + Assert
        try {
          await readConfig(ctx);
          expect.unreachable('readConfig must throw on a junk no-`=` line');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          expect(err.data).toMatchObject({ line: 1 });
        }
      });
    });
  });

  describe('Given a header starting with `[` but missing `]`', () => {
    describe('When readConfig', () => {
      it('Then it refuses with CONFIG_PARSE_ERROR on line 1 like git', async () => {
        // Arrange — `[core.` starts with `[` but never closes; git refuses it.
        const ctx = createMemoryContext();
        await seed(ctx, '[core.\n  bare = true\n');

        // Act + Assert
        try {
          await readConfig(ctx);
          expect.unreachable('readConfig must refuse a header missing its `]`');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          if (err.data.code === 'CONFIG_PARSE_ERROR') {
            expect(err.data.line).toBe(1);
          }
        }
      });
    });
  });

  describe('Given a header with neither bracket where one is required', () => {
    describe('When readConfig', () => {
      it('Then it refuses with CONFIG_PARSE_ERROR on line 1 like git', async () => {
        // Arrange — `[core)` has `[` but `)` not `]`, so it never closes; git refuses.
        const ctx = createMemoryContext();
        await seed(ctx, '[core)\n  bare = true\n');

        // Act + Assert
        try {
          await readConfig(ctx);
          expect.unreachable('readConfig must refuse a header with no closing bracket');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          if (err.data.code === 'CONFIG_PARSE_ERROR') {
            expect(err.data.line).toBe(1);
          }
        }
      });
    });
  });

  describe('Given a `[remote "origin]` header with an unterminated subsection quote', () => {
    describe('When readConfig', () => {
      it('Then it throws CONFIG_PARSE_ERROR on the offending line', async () => {
        // Arrange — unclosed quote: git refuses the file with "bad config line N"
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin]\n  url = https://example.com/r.git\n');

        // Act + Assert
        try {
          await readConfig(ctx);
          expect.unreachable('readConfig must throw on an unclosed subsection quote');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          expect(err.data).toMatchObject({ line: 1 });
        }
      });
    });
  });

  describe('Given a `[core "sub"]` section before a plain `[core]`', () => {
    describe('When readConfig', () => {
      it('Then the subsectioned core is ignored', async () => {
        // Arrange — core with a subsection must NOT be treated as `[core]`.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n[core "weird"]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — `[core "weird"]` is ignored, so `bare` stays false.
        expect(result.core?.bare).toBe(false);
      });
    });
  });

  describe('Given a non-branch subsectionless section with branch-like keys', () => {
    describe('When readConfig', () => {
      it('Then it is not parsed as `[branch]`', async () => {
        // Arrange — `[foo]` must not satisfy the `[branch]` branch.
        const ctx = createMemoryContext();
        await seed(ctx, '[foo]\n  remote = origin\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch).toBeUndefined();
      });
    });
  });

  describe('Given a `[remote]` section with url and an unrecognized key', () => {
    describe('When readConfig', () => {
      it('Then the unrecognized key is not treated as fetch', async () => {
        // Arrange — only the literal key `fetch` may append to remote.fetch.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "o"]\n  url = u\n  bogus = B\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('o')?.fetch).toBeUndefined();
      });
    });
  });

  describe('Given a `[remote]` section with url and an unrecognized valued key', () => {
    describe('When readConfig', () => {
      it('Then the unrecognized key is not treated as partialCloneFilter', async () => {
        // Arrange — only the literal key `partialclonefilter` may set that field.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "o"]\n  url = u\n  bogus = B\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('o')?.partialCloneFilter).toBeUndefined();
      });
    });
  });

  describe('Given a `[remote]` section with a url but no fetch lines', () => {
    describe('When readConfig', () => {
      it('Then fetch stays absent (not an empty array)', async () => {
        // Arrange — finalize must not synthesize an empty fetch array.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "o"]\n  url = u\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('o')?.fetch).toBeUndefined();
      });
    });
  });

  describe('Given a subsectionless `[remote]` section with pushDefault', () => {
    describe('When readConfig', () => {
      it('Then remotePushDefault is set to the configured remote name', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote]\n  pushDefault = origin\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remotePushDefault).toBe('origin');
      });
    });
  });

  describe('Given a subsectionless `[remote]` section with an unrelated key', () => {
    describe('When readConfig', () => {
      it('Then remotePushDefault stays undefined (only pushDefault is read)', async () => {
        // Arrange — `foo` is not `pushDefault`, so it must never set remotePushDefault.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote]\n  foo = bar\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remotePushDefault).toBeUndefined();
      });
    });
  });

  describe('Given a `[remote "origin"]` subsection with pushDefault', () => {
    describe('When readConfig', () => {
      it('Then remotePushDefault stays undefined (per-remote pushDefault is ignored)', async () => {
        // Arrange — only the subsectionless `[remote]` carries remote.pushDefault.
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "origin"]\n  url = u\n  pushDefault = other\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remotePushDefault).toBeUndefined();
      });
    });
  });

  describe('Given two `[branch "main"]` sections each setting a different single key', () => {
    describe('When readConfig', () => {
      it('Then both keys accumulate', async () => {
        // Arrange — the second section must merge onto the first, not replace it.
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  remote = a\n[branch "main"]\n  merge = m\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — `remote` from the first section must survive the second merge.
        expect(result.branch?.get('main')?.remote).toBe('a');
        expect(result.branch?.get('main')?.merge).toBe('m');
      });
    });
  });

  describe('Given a `[branch]` section with remote and an unrecognized key', () => {
    describe('When readConfig', () => {
      it('Then the unrecognized key is not treated as merge', async () => {
        // Arrange — only the literal key `merge` may populate branch.merge.
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "main"]\n  remote = origin\n  bogus = B\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.branch?.get('main')?.merge).toBeUndefined();
      });
    });
  });

  describe('Given a config with no `[core]` section', () => {
    describe('When readConfig', () => {
      it('Then `core` is absent from the result', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n  name = N\n  email = e@x.com\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — `core` key must not be present at all.
        expect('core' in result).toBe(false);
      });
    });
  });

  describe('Given a `[core]` section with only excludesFile', () => {
    describe('When readConfig', () => {
      it('Then `bare` is absent from core', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  excludesfile = /etc/gitignore\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — no `bare` key when bare was never configured.
        expect(result.core?.excludesFile).toBe('/etc/gitignore');
        expect('bare' in (result.core ?? {})).toBe(false);
      });
    });
  });

  describe('Given a `[core]` section with only bare', () => {
    describe('When readConfig', () => {
      it('Then `excludesFile` is absent from core', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — no `excludesFile` key when it was never configured.
        expect(result.core?.bare).toBe(true);
        expect('excludesFile' in (result.core ?? {})).toBe(false);
      });
    });
  });

  describe('Given a `[core]` section with only sshCommand', () => {
    describe('When readConfig', () => {
      it('Then `sshCommand` is set and `bare` is absent from core', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  sshCommand = ssh -v\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — sshCommand round-trips verbatim; no `bare` key when unconfigured.
        expect(result.core?.sshCommand).toBe('ssh -v');
        expect('bare' in (result.core ?? {})).toBe(false);
      });
    });
  });

  describe('Given a `[core]` section with a valueless sshCommand key', () => {
    describe('When readConfig', () => {
      it('Then `sshCommand` is absent from core', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  sshCommand\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — a valueless key is treated as absent for the string-typed field.
        expect('sshCommand' in (result.core ?? {})).toBe(false);
      });
    });
  });

  describe('Given a config with no `[remote]` section', () => {
    describe('When readConfig', () => {
      it('Then `remote` is absent from the result', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect('remote' in result).toBe(false);
      });
    });
  });

  describe('Given a config with no `[branch]` section', () => {
    describe('When readConfig', () => {
      it('Then `branch` is absent from the result', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect('branch' in result).toBe(false);
      });
    });
  });

  describe('Given a section header with whitespace inside the brackets (`[ core ]`)', () => {
    describe('When readConfig', () => {
      it('Then it refuses with CONFIG_PARSE_ERROR on line 1 like git (no trim-accept)', async () => {
        // Arrange — git's unquoted section grammar is `[A-Za-z0-9.-]+` with no
        // whitespace; `[ core ]` is not trimmed to `core` but refused outright.
        const ctx = createMemoryContext();
        await seed(ctx, '[ core ]\n  bare = true\n');

        // Act + Assert
        try {
          await readConfig(ctx);
          expect.unreachable('readConfig must refuse a whitespace-bearing header');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          if (err.data.code === 'CONFIG_PARSE_ERROR') {
            expect(err.data.line).toBe(1);
            expect(err.data.source).toBe(`${ctx.layout.gitDir}/config`);
          }
        }
      });
    });
  });

  describe('Given a `[foo "bar"]` section (subsectioned, not branch) carrying remote/merge keys', () => {
    describe('When readConfig', () => {
      it('Then it is NOT parsed as `[branch]`', async () => {
        // Arrange — `[foo "bar"]` has a subsection but section name `foo`.
        // Forcing the `sec.section === 'branch'` operand to `true` would make
        // any subsectioned section populate `branch`.
        const ctx = createMemoryContext();
        await seed(ctx, '[foo "bar"]\n  remote = origin\n  merge = refs/heads/x\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — branch must stay absent; the `foo` section is unknown.
        expect(result.branch).toBeUndefined();
      });
    });
  });

  describe('Given a config with a [core] sparseCheckout value', () => {
    describe('When readConfig', () => {
      it.each([
        {
          config: '[core]\n  sparseCheckout = true\n',
          expected: true,
          label: 'parsed.core.sparseCheckout is true',
        },
        {
          config: '[core]\n  sparseCheckout = false\n',
          expected: false,
          label: 'parsed.core.sparseCheckout is false',
        },
        {
          config: '[core]\n  SPARSECHECKOUT = true\n',
          expected: true,
          label: 'the key match is case-insensitive',
        },
        {
          config: '[core]\n  sparseCheckout = yes\n',
          expected: true,
          label: 'parsed.core.sparseCheckout is true (truthy alias)',
        },
      ])('Then $label', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.sparseCheckout).toBe(expected);
      });
    });
  });

  describe('Given a config with a [core] sparseCheckoutCone value', () => {
    describe('When readConfig', () => {
      it.each([
        {
          config: '[core]\n  sparseCheckoutCone = true\n',
          expected: true,
          label: 'parsed.core.sparseCheckoutCone is true',
        },
        {
          config: '[core]\n  sparseCheckoutCone = false\n',
          expected: false,
          label: 'parsed.core.sparseCheckoutCone is false',
        },
        {
          config: '[core]\n  SparseCheckoutCone = on\n',
          expected: true,
          label: 'the key match is case-insensitive',
        },
      ])('Then $label', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.sparseCheckoutCone).toBe(expected);
      });
    });
  });

  describe('Given only sparseCheckout in [core]', () => {
    describe('When readConfig', () => {
      it('Then core is emitted with just that field', async () => {
        // Arrange — guards the finalizeCore arm for sparseCheckout: it must be the
        // sole key in the emitted object, with no sibling keys synthesized.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  sparseCheckout = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual({ sparseCheckout: true });
      });
    });
  });

  describe('Given only sparseCheckoutCone in [core]', () => {
    describe('When readConfig', () => {
      it('Then core is emitted with just that field', async () => {
        // Arrange — guards the finalizeCore arm for sparseCheckoutCone in isolation.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  sparseCheckoutCone = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual({ sparseCheckoutCone: true });
      });
    });
  });

  describe('Given a config with a [core] symlinks value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n  symlinks = false\n', expected: { symlinks: false } },
        { config: '[core]\n  Symlinks = yes\n', expected: { symlinks: true } },
        { config: '[core]\n  symlinks\n', expected: { symlinks: true } },
        { config: '[core]\n  symlinks = maybe\n', expected: undefined },
      ])('Then $config parses to core $expected', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual(expected);
      });
    });
  });

  describe('Given a config with a [core] fileMode value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n  filemode = false\n', expected: { fileMode: false } },
        { config: '[core]\n  FileMode = yes\n', expected: { fileMode: true } },
        { config: '[core]\n  filemode\n', expected: { fileMode: true } },
        { config: '[core]\n  filemode = maybe\n', expected: undefined },
      ])('Then $config parses to core $expected', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual(expected);
      });
    });
  });

  describe('Given a config with a [core] quotePath value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n  quotePath = false\n', expected: { quotePath: false } },
        { config: '[core]\n  quotepath\n', expected: { quotePath: true } },
        {
          config: '[core]\n  quotepath = false\n  QuotePath = yes\n',
          expected: { quotePath: true },
        },
        { config: '[core]\n  quotepath = maybe\n', expected: undefined },
      ])('Then $config parses to core $expected', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.core).toEqual(expected);
      });
    });
  });

  describe('Given a config with a [core] ignoreCase value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n  ignorecase = true\n', expected: { ignoreCase: true } },
        { config: '[core]\n  IgnoreCase = off\n', expected: { ignoreCase: false } },
        { config: '[core]\n  ignorecase\n', expected: { ignoreCase: true } },
        { config: '[core]\n  ignorecase = maybe\n', expected: undefined },
      ])('Then $config parses to core $expected', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual(expected);
      });
    });
  });

  describe('Given a [core] with bare set but no sparse keys', () => {
    describe('When readConfig', () => {
      it('Then no sparse keys are emitted', async () => {
        // Arrange — the finalizeCore `!== undefined` arms must not synthesize the
        // sparse keys when they were never configured.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — strict shape: only `bare`, neither sparse key present.
        expect(result.core).toStrictEqual({ bare: true });
      });
    });
  });

  describe('Given both sparseCheckout and sparseCheckoutCone set', () => {
    describe('When readConfig', () => {
      it('Then both round-trip independently', async () => {
        // Arrange — sparseCheckout=true, sparseCheckoutCone=false: distinct values
        // prove the two arms parse separate keys, not the same one.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  sparseCheckout = true\n  sparseCheckoutCone = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual({ sparseCheckout: true, sparseCheckoutCone: false });
      });
    });
  });

  describe('Given a config with a [core] compression value', () => {
    describe('When readConfig', () => {
      it.each([
        {
          config: '[core]\n  loosecompression = 9\n',
          expected: 9,
          label: 'parsed.core.looseCompression is 9',
        },
        {
          config: '[core]\n  loosecompression = 1k\n',
          expected: 1024,
          label: 'parsed.core.looseCompression is 1024 (unit multiplier wired)',
        },
        {
          config: '[core]\n  loosecompression = 1\n  compression = 9\n',
          expected: 1,
          label: 'looseCompression is 1 (loosecompression wins when it appears before compression)',
        },
        {
          config: '[core]\n  compression = 9\n  loosecompression = 1\n',
          expected: 1,
          label: 'looseCompression is 1 (loosecompression wins when it appears after compression)',
        },
        {
          config: '[core]\n  compression = 9\n',
          expected: 9,
          label: 'looseCompression is 9 (compression fallback)',
        },
      ])('Then $label', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.looseCompression).toBe(expected);
      });
    });
  });

  describe('Given a [core] section with no valid compression value', () => {
    describe('When readConfig', () => {
      it.each([
        {
          config: '[core]\n  bare = true\n',
          label: 'parsed.core.looseCompression is absent (no int compression key)',
        },
        {
          config: '[core]\n\tloosecompression\n',
          label: 'looseCompression is absent and no exception is thrown (valueless)',
        },
        {
          config: '[core]\n  loosecompression = abc\n',
          label: 'looseCompression is absent and no exception is thrown (invalid int, lenient)',
        },
      ])('Then $label', async ({ config }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.looseCompression).toBeUndefined();
      });
    });
  });

  describe('Given only loosecompression = 9 in [core]', () => {
    describe('When readConfig', () => {
      it('Then core is emitted with just that field', async () => {
        // Arrange — guards the finalizeCore arm for looseCompression in isolation
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  loosecompression = 9\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core).toEqual({ looseCompression: 9 });
      });
    });
  });

  describe('Given a config with a [core] maxTreeDepth value', () => {
    describe('When readConfig', () => {
      it('Then parsed.core.maxTreeDepth carries the value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tmaxTreeDepth = 4096\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.maxTreeDepth).toBe(4096);
      });
    });
  });

  describe('Given a [core] section with an invalid maxTreeDepth value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n\tmaxTreeDepth = 2.5\n', label: 'invalid unit (2.5)' },
        {
          config: '[core]\n\tmaxTreeDepth = 2147483648\n',
          label: 'out of range (2147483648 — the C-int narrowing applies here too)',
        },
      ])(
        'Then maxTreeDepth is absent and readConfig does not throw ($label)',
        async ({ config }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, config);

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.core?.maxTreeDepth).toBeUndefined();
        },
      );
    });
  });
  describe('Given a config with a [core] deltaBaseCacheLimit value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n\tdeltaBaseCacheLimit = 96m\n', expected: 100_663_296 },
        { config: '[core]\n\tdeltaBaseCacheLimit = 1K\n', expected: 1_024 },
        { config: '[core]\n\tdeltaBaseCacheLimit = 0x6000000\n', expected: 100_663_296 },
        { config: '[core]\n\tdeltaBaseCacheLimit = 0\n', expected: 0 },
      ])('Then parsed.core.deltaBaseCacheLimit is $expected', async ({ config, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.deltaBaseCacheLimit).toBe(expected);
      });
    });
  });

  describe('Given a [core] section with an invalid deltaBaseCacheLimit value', () => {
    describe('When readConfig', () => {
      it.each([
        { config: '[core]\n\tdeltaBaseCacheLimit = -1\n', label: 'invalid unit (-1)' },
        { config: '[core]\n\tdeltaBaseCacheLimit = abc\n', label: 'invalid unit (abc)' },
        { config: '[core]\n\tdeltaBaseCacheLimit = 1.5m\n', label: 'invalid unit (1.5m)' },
      ])(
        'Then deltaBaseCacheLimit is absent and readConfig does not throw ($label)',
        async ({ config }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, config);

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.core?.deltaBaseCacheLimit).toBeUndefined();
        },
      );
    });
  });

  describe('Given a [core] section carrying core.bigFileThreshold alongside a sibling unsigned-size key', () => {
    describe('When readConfig', () => {
      it('Then bigFileThreshold populates its own field and deltaBaseCacheLimit stays absent — same grammar, different key', async () => {
        // Arrange — `core.bigFileThreshold` shares the SAME unsigned-size
        // grammar as `deltaBaseCacheLimit`, so a dispatch that stopped
        // discriminating on the key name would alias one onto the other;
        // `whitespace` is a real git key tsgit still does not model (see the
        // "must not promote core into existence" suite above), planted here
        // to prove its value leaves no trace either.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\twhitespace = true\n\tbigFileThreshold = 512m\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bigFileThreshold).toBe(512 * 1024 * 1024);
        expect(result.core?.deltaBaseCacheLimit).toBeUndefined();
      });
    });
  });

  describe('Given a [core] section carrying core.bigFileThreshold alongside packedGitLimit', () => {
    describe('When readConfig', () => {
      it('Then each key populates its own field — same grammar, different key', async () => {
        // Arrange — same discrimination proof as above, against
        // `packedGitLimit` instead of `deltaBaseCacheLimit`.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tpackedGitLimit = 4m\n\tbigFileThreshold = 512m\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bigFileThreshold).toBe(512 * 1024 * 1024);
        expect(result.core?.packedGitLimit).toBe(4 * 1024 * 1024);
      });
    });
  });

  describe.each(['packedGitWindowSize', 'packedGitLimit', 'bigFileThreshold'] as const)(
    'Given a config with a [core] %s value',
    (key) => {
      describe('When readConfig', () => {
        it.each([
          { value: '0', expected: 0 },
          { value: '1', expected: 1 },
          { value: '1k', expected: 1_024 },
          { value: '4g', expected: 4_294_967_296 },
          { value: '9223372036854775807', expected: Number(BigInt('9223372036854775807')) },
        ])(`Then parsed.core.${key} is $expected for $value`, async ({ value, expected }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[core]\n\t${key} = ${value}\n`);

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.core?.[key]).toBe(expected);
        });
      });
    },
  );

  describe.each(['packedGitWindowSize', 'packedGitLimit', 'bigFileThreshold'] as const)(
    'Given a [core] section with an invalid %s value',
    (key) => {
      describe('When readConfig', () => {
        it.each([
          { config: `[core]\n\t${key} = -1\n`, label: 'invalid unit (-1)' },
          { config: `[core]\n\t${key} = abc\n`, label: 'invalid unit (abc)' },
          { config: `[core]\n\t${key} = \n`, label: 'invalid unit (empty)' },
          { config: `[core]\n\t${key}\n`, label: 'invalid unit (valueless)' },
          { config: `[core]\n\t${key} = 18446744073709551616\n`, label: 'out of range (2**64)' },
        ])(`Then ${key} is absent and readConfig does not throw ($label)`, async ({ config }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, config);

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.core?.[key]).toBeUndefined();
        });
      });
    },
  );

  describe('Given a cached config and invalidateConfigCache for that context', () => {
    describe('When readConfig is called again', () => {
      it('Then the file is re-read', async () => {
        // Arrange — the production per-context invalidator drops the stale entry.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        invalidateConfigCache(ctx);
        await readConfig(ctx);

        // Assert — the dropped entry forces a second underlying scope walk.
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD * 2);
      });
    });
  });

  describe('Given invalidateConfigCache for one context', () => {
    describe('When another context reads', () => {
      it('Then the other context keeps its cache', async () => {
        // Arrange — invalidation is per-context: dropping ctxA must not evict ctxB.
        const ctxA = createMemoryContext();
        const ctxB = createMemoryContext();
        await seed(ctxA, '[core]\n  bare = true\n');
        await seed(ctxB, '[core]\n  bare = true\n');
        const spyB = vi.spyOn(ctxB.fs, 'readUtf8');

        // Act
        await readConfig(ctxA);
        await readConfig(ctxB);
        invalidateConfigCache(ctxA);
        await readConfig(ctxB);

        // Assert — ctxB still served from cache: only its own one scope walk.
        expect(spyB).toHaveBeenCalledTimes(READS_PER_LOAD);
      });
    });
  });

  describe('Given a context never read before', () => {
    describe('When invalidateConfigCache is called', () => {
      it('Then no error is thrown', async () => {
        // Arrange — `cache.delete` of an absent key is a harmless no-op.
        const ctx = createMemoryContext();

        // Assert
        expect(() => invalidateConfigCache(ctx)).not.toThrow();
      });
    });
  });

  describe('Given a memoizeGateVerdict call rejects after its cache entry was already replaced by a fresh one', () => {
    describe("When the stale call's rejection handler runs its cleanup", () => {
      it('Then it must not evict the fresh entry it no longer owns', async () => {
        // Arrange — a stale `compute` that stays pending until we reject it
        // by hand, so a fresh call can populate a NEW entry in between.
        const ctx = createMemoryContext();
        let rejectStale: (err: unknown) => void = () => {};
        const stale = new Promise<FilePath>((_resolve, reject) => {
          rejectStale = reject;
        });
        const computeStale = () => stale;
        const computeFresh = vi.fn(async () => 'fresh-verdict' as unknown as FilePath);
        const computeThird = vi.fn(async () => 'third-verdict' as unknown as FilePath);

        // Act — start the stale call, then externally invalidate (dropping
        // it from the memo) and populate a fresh entry before the stale
        // call's own rejection ever fires.
        const staleResult = memoizeGateVerdict(ctx, computeStale);
        invalidateConfigCache(ctx);
        const freshResult = memoizeGateVerdict(ctx, computeFresh);
        rejectStale(new Error('stale rejection'));
        await expect(staleResult).rejects.toThrow('stale rejection');
        await freshResult;

        // A third call must still be served by the fresh entry rather than
        // triggering a new compute.
        await memoizeGateVerdict(ctx, computeThird);

        // Assert
        expect(computeThird).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given the operational gate has opened an epoch for this command', () => {
    describe('When three sequential readConfig calls follow', () => {
      it('Then only the gate itself pays a stat of config (the three reads are free)', async () => {
        // Arrange
        const base = createMemoryContext();
        await seedHead(base);
        await seed(base, '[core]\n  bare = true\n');
        const { ctx, calls } = instrumentedContext(base);

        // Act
        await assertOperationalRepository(ctx);
        await readConfig(ctx);
        await readConfig(ctx);
        await readConfig(ctx);

        // Assert
        expect(configStatCalls(calls())).toBe(1);
      });
    });

    describe('When the worktree extension is on and the sparse matcher is loaded twice', () => {
      it('Then config is stat-ed once and config.worktree once per read', async () => {
        // Arrange
        const base = createMemoryContext();
        await seedHead(base);
        await seed(base, '[extensions]\n\tworktreeConfig = true\n');
        await base.fs.writeUtf8(
          `${base.layout.gitDir}/config.worktree`,
          '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = true\n',
        );
        const { ctx, calls } = instrumentedContext(base);

        // Act
        await assertOperationalRepository(ctx);
        await loadSparseMatcher(ctx);
        await loadSparseMatcher(ctx);

        // Assert
        const worktreeStats = calls().filter(
          (c) => c.method === 'stat' && c.path.endsWith('/config.worktree'),
        ).length;
        expect(configStatCalls(calls())).toBe(1);
        expect(worktreeStats).toBe(3);
      });
    });

    describe('When a raw writeUtf8 rewrites the file inside the epoch', () => {
      it('Then a readConfig within the same command does not see it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedHead(ctx);
        await seed(ctx, '[core]\n  bare = true\n');
        await assertOperationalRepository(ctx);

        // Act — a raw rewrite past the epoch, no invalidateConfigCache call
        await seed(ctx, '[core]\n  bare = false\n');
        const result = await readConfig(ctx);

        // Assert — still the trusted, pre-rewrite value
        expect(result.core?.bare).toBe(true);
      });

      it('Then the NEXT operational gate observes it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedHead(ctx);
        await seed(ctx, '[core]\n  bare = true\n');
        await assertOperationalRepository(ctx);
        await seed(ctx, '[core]\n  bare = false\n');

        // Act — the next command's gate re-stats and re-keys the epoch
        await assertOperationalRepository(ctx);
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(false);
      });
    });

    describe('When invalidateConfigCache runs inside the epoch', () => {
      it('Then the trusted bit is cleared and the next readConfig stats again', async () => {
        // Arrange
        const base = createMemoryContext();
        await seedHead(base);
        await seed(base, '[core]\n  bare = true\n');
        const { ctx, calls } = instrumentedContext(base);
        await assertOperationalRepository(ctx);

        // Act
        invalidateConfigCache(ctx);
        await readConfig(ctx);

        // Assert — the epoch's own stat, plus one more paid by the freshly untrusted read
        expect(configStatCalls(calls())).toBe(2);
      });
    });
  });

  describe('Given a layout the trust gate refused', () => {
    describe('When openConfigEpoch runs on it', () => {
      it.each([
        { label: 'an untrusted owner', derive: untrustedCtx },
        { label: 'an implicit bare repository', derive: implicitBareCtx },
      ])('Then $label is passed over with no stat and no epoch to serve', async ({ derive }) => {
        // Arrange — the refused layout shares the session with a trusted
        // Context, so a cache entry seeded here would be served to it.
        const base = createMemoryContext();
        await seed(base, '[core]\n  bare = true\n');
        const { ctx, calls } = instrumentedContext(base);

        // Act
        await openConfigEpoch(derive(ctx));

        // Assert — no stat paid, and the trusted read still pays its own.
        expect(configStatCalls(calls())).toBe(0);
        await readConfig(ctx);
        expect(configStatCalls(calls())).toBe(1);
      });
    });
  });

  describe('Given a session whose epoch is re-opened with the config file unchanged', () => {
    describe('When the second openConfigEpoch runs', () => {
      it('Then the existing parse is kept rather than the file being read twice', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = true\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await openConfigEpoch(ctx);
        await readConfig(ctx);
        await openConfigEpoch(ctx);
        await readConfig(ctx);

        // Assert
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD);
      });

      it('Then the kept entry stays trusted, so the reads after it pay no stat', async () => {
        // Arrange
        const base = createMemoryContext();
        await seed(base, '[core]\n  bare = true\n');
        const { ctx, calls } = instrumentedContext(base);

        // Act
        await openConfigEpoch(ctx);
        await readConfig(ctx);
        await openConfigEpoch(ctx);
        await readConfig(ctx);

        // Assert — one stat per epoch open, none from either read
        expect(configStatCalls(calls())).toBe(2);
      });
    });
  });

  describe('Given readConfig has warmed the cache for a config with a valueless [core] path-like', () => {
    describe('When findFirstValuelessEntry runs on the same context', () => {
      it('Then fs.readUtf8 for the config path is invoked once across both', async () => {
        // Arrange — one tokenize/read shared between the parse and the finder.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\texcludesfile\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        const result = await findFirstValuelessEntry(ctx, 'core', undefined, ['excludesfile']);

        // Assert — the finder served the cached entry, no second scope walk.
        expect(result?.key).toBe('core.excludesfile');
        expect(result?.line).toBe(2);
        expect(result?.source).toBe(`${ctx.layout.gitDir}/config`);
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD);
      });

      it('Then after invalidateConfigCache the next finder re-reads (spy count 2)', async () => {
        // Arrange — shared invalidation drops both parse and tokens together.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\texcludesfile\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        invalidateConfigCache(ctx);
        await findFirstValuelessEntry(ctx, 'core', undefined, ['excludesfile']);

        // Assert
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD * 2);
      });
    });

    describe('When findFirstValuelessEntry runs before readConfig', () => {
      it('Then a finder before readConfig also serves the cache (single read)', async () => {
        // Arrange — the finder warms the same entry readConfig then reuses.
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\texcludesfile\n');
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        const found = await findFirstValuelessEntry(ctx, 'core', undefined, ['excludesfile']);
        const parsed = await readConfig(ctx);

        // Assert — one scope walk, and readConfig yields the parse built from it.
        expect(found?.key).toBe('core.excludesfile');
        expect(parsed.core).toBeUndefined();
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD);
      });
    });
  });

  describe('Given an absent config the cache has warmed', () => {
    describe('When findFirstValuelessEntry runs on the same context', () => {
      it('Then an absent config is served from cache without a second fs hit', async () => {
        // Arrange — the FILE_NOT_FOUND outcome caches tokens: [] for the finder.
        const ctx = createMemoryContext();
        const spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await readConfig(ctx);
        const result = await findFirstValuelessEntry(ctx, 'core', undefined, ['excludesfile']);

        // Assert
        expect(result).toBeUndefined();
        expect(spy).toHaveBeenCalledTimes(READS_PER_LOAD);
      });
    });
  });

  describe('partial-clone keys', () => {
    describe('Given an [extensions] partialClone entry', () => {
      describe('When readConfig', () => {
        it('Then extensions.partialClone is set', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[extensions]\n\tpartialClone = origin\n');

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.extensions?.partialClone).toBe('origin');
        });
      });
    });

    describe('Given an [extensions] partialclone key in lower case', () => {
      describe('When readConfig', () => {
        it('Then it is still parsed', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[extensions]\n\tpartialclone = upstream\n');

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.extensions?.partialClone).toBe('upstream');
        });
      });
    });

    describe('Given a config with no matching [extensions] section, When readConfig', () => {
      it.each([
        { config: '[core]\n\tbare = false\n', label: 'no [extensions] section at all' },
        {
          config: '[other]\npartialclone = origin\n',
          label: 'a partialclone key under a non-extensions section',
        },
        {
          config: '[extensions "sub"]\n\tpartialclone = origin\n',
          label: 'an [extensions "sub"] subsection (not treated as [extensions])',
        },
      ])('Then extensions is undefined ($label)', async ({ config }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.extensions).toBeUndefined();
      });
    });

    describe('Given a [remote] promisor = true', () => {
      describe('When readConfig', () => {
        it('Then the remote entry is a promisor', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(
            ctx,
            '[remote "origin"]\n\turl = https://example.com/r.git\n\tpromisor = true\n',
          );

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.remote?.get('origin')?.promisor).toBe(true);
        });
      });
    });

    describe('Given a [remote] partialclonefilter', () => {
      describe('When readConfig', () => {
        it('Then the stored filter is parsed', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(
            ctx,
            '[remote "origin"]\n\turl = https://example.com/r.git\n\tpartialclonefilter = blob:none\n',
          );

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.remote?.get('origin')?.partialCloneFilter).toBe('blob:none');
        });
      });
    });

    describe('Given a [remote] url key in upper case', () => {
      describe('When readConfig', () => {
        it('Then it is still parsed', async () => {
          // Arrange — git config keys are case-insensitive.
          const ctx = createMemoryContext();
          await seed(ctx, '[remote "origin"]\n\tURL = https://example.com/r.git\n');

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.remote?.get('origin')?.url).toBe('https://example.com/r.git');
        });
      });
    });

    describe('Given a [remote] with only a url', () => {
      describe('When readConfig', () => {
        it('Then promisor and filter stay undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[remote "origin"]\n\turl = https://example.com/r.git\n');

          // Act
          const result = await readConfig(ctx);

          // Assert
          const remote = result.remote?.get('origin');
          expect(remote?.promisor).toBeUndefined();
          expect(remote?.partialCloneFilter).toBeUndefined();
        });
      });
    });

    describe('Given a [remote] pushurl set', () => {
      describe('When readConfig', () => {
        it('Then pushUrl is parsed alongside url', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(
            ctx,
            '[remote "origin"]\n\turl = https://e.com/r.git\n\tpushurl = git@e.com:r.git\n',
          );

          // Act
          const result = await readConfig(ctx);

          // Assert
          const remote = result.remote?.get('origin');
          expect(remote?.url).toBe('https://e.com/r.git');
          expect(remote?.pushUrl).toBe('git@e.com:r.git');
        });
      });
    });

    describe('Given a [remote] without pushurl', () => {
      describe('When readConfig', () => {
        it('Then pushUrl stays undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[remote "origin"]\n\turl = https://e.com/r.git\n');

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.remote?.get('origin')?.pushUrl).toBeUndefined();
        });
      });
    });

    describe('Given a [remote] PUSHURL upper-cased', () => {
      describe('When readConfig', () => {
        it('Then it is parsed (case-insensitive key)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[remote "origin"]\n\tPUSHURL = git@e.com:r.git\n');

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.remote?.get('origin')?.pushUrl).toBe('git@e.com:r.git');
        });
      });
    });

    describe('Given a [remote] section with an unrecognised key', () => {
      describe('When readConfig', () => {
        it('Then partialCloneFilter stays undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(
            ctx,
            '[remote "origin"]\n\turl = https://e/r.git\n\tpushurl = https://e/p.git\n',
          );

          // Act
          const result = await readConfig(ctx);

          // Assert — only the `partialclonefilter` key sets the field.
          expect(result.remote?.get('origin')?.partialCloneFilter).toBeUndefined();
        });
      });
    });

    describe('Given an [extensions] section with a non-partialclone key', () => {
      describe('When readConfig', () => {
        it('Then partialClone stays undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[extensions]\nname = enabled\n');

          // Act
          const result = await readConfig(ctx);

          // Assert — only the `partialclone` key populates extensions.
          expect(result.extensions?.partialClone).toBeUndefined();
        });
      });
    });
  });
});

describe('primitives/config-read parseIniSections', () => {
  describe('Given INI text with a subsection, comment, and continuation', () => {
    describe('When parseIniSections', () => {
      it('Then sections carry section/subsection/entries', () => {
        // Arrange
        const text =
          '[core]\n\tbare = true\n# a comment\n[remote "origin"]\n\turl = https://e\\\n/r.git\n';

        // Act
        const result: ReadonlyArray<IniSection> = parseIniSections(text);

        // Assert
        expect(result).toEqual([
          { section: 'core', subsection: undefined, entries: [{ key: 'bare', value: 'true' }] },
          {
            section: 'remote',
            subsection: 'origin',
            entries: [{ key: 'url', value: 'https://e/r.git' }],
          },
        ]);
      });
    });
  });

  describe('Given empty text', () => {
    describe('When parseIniSections', () => {
      it('Then returns no sections', () => {
        // Arrange
        const text = '';

        // Act
        const result = parseIniSections(text);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('primitives/config-read value grammar', () => {
  const configTextFor = (raw: string): string => `[test]\n\tv = ${raw}\n`;

  const firstValue = (sections: ReadonlyArray<IniSection>): string | null | undefined =>
    sections[0]?.entries[0]?.value;

  describe('Given a quoted or quote-toggled value, When parseIniSections', () => {
    it.each([
      ['"a b"', 'a b'],
      ['a" b "c', 'a b c'],
      ['""', ''],
      ['"a "', 'a '],
      ['"a # c"', 'a # c'],
      ['"a ; c"', 'a ; c'],
    ])('Then %j parses to %j (quotes stripped, spans concatenated)', (raw, expected) => {
      // Arrange
      const text = configTextFor(raw);

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(firstValue(result)).toBe(expected);
    });
  });

  describe('Given escape sequences inside and outside quotes, When parseIniSections', () => {
    it.each([
      ['a\\nb', 'a\nb'],
      ['a\\tb', 'a\tb'],
      ['a\\bb', 'a\bb'],
      ['a\\"b', 'a"b'],
      ['a\\\\b', 'a\\b'],
      ['"a\\nb"', 'a\nb'],
      ['"a\\tb"', 'a\tb'],
      ['"a\\\\b"', 'a\\b'],
    ])('Then %j decodes to %j', (raw, expected) => {
      // Arrange
      const text = configTextFor(raw);

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(firstValue(result)).toBe(expected);
    });
  });

  describe('Given whitespace around and inside the value, When parseIniSections', () => {
    it.each([
      ['   a', 'a'],
      ['a   ', 'a'],
      ['a   b', 'a   b'],
      ['a\tb', 'a\tb'],
      ['a\r', 'a'],
      ['\ra', 'a'],
      ['a\rb', 'a\rb'],
      ['"a\r"', 'a\r'],
      ['\x0ba', '\x0ba'],
      ['a\x0b', 'a\x0b'],
      ['a\x0c', 'a\x0c'],
    ])('Then %j parses to %j (GIT_SPACE trim: space/tab/CR only)', (raw, expected) => {
      // Arrange
      const text = configTextFor(raw);

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(firstValue(result)).toBe(expected);
    });

    it('Then a quote toggle resets the trailing-whitespace trim', () => {
      // Arrange
      const text = configTextFor('a ""');

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(firstValue(result)).toBe('a ');
    });

    it('Then an escape append resets the trailing-whitespace trim', () => {
      // Arrange
      const text = configTextFor('a \\t');

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(firstValue(result)).toBe('a \t');
    });
  });

  describe('Given backslash continuations, When parseIniSections', () => {
    it('Then the continuation line leading whitespace is preserved as interior', () => {
      // Arrange
      const text = '[test]\n\tv = a\\\n   b\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result[0]?.entries).toEqual([{ key: 'v', value: 'a   b' }]);
    });

    it('Then an escaped backslash at end of line is not a continuation', () => {
      // Arrange
      const text = '[test]\n\tv = a\\\\\n\tw = c\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result[0]?.entries).toEqual([
        { key: 'v', value: 'a\\' },
        { key: 'w', value: 'c' },
      ]);
    });

    it('Then a continuation inside a quote span carries the quote state across lines', () => {
      // Arrange
      const text = '[test]\n\tv = "a\\\nb"\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result[0]?.entries).toEqual([{ key: 'v', value: 'ab' }]);
    });

    it('Then a continuation on the final line ends the value without error', () => {
      // Arrange — git fakes an end-of-line at EOF.
      const text = '[test]\n\tv = a\\';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result[0]?.entries).toEqual([{ key: 'v', value: 'a' }]);
    });

    it('Then a section header after a continued value is still recognized', () => {
      // Arrange
      const text = '[test]\n\tv = a\\\nb\n[next]\n\tw = c\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result).toEqual([
        { section: 'test', subsection: undefined, entries: [{ key: 'v', value: 'ab' }] },
        { section: 'next', subsection: undefined, entries: [{ key: 'w', value: 'c' }] },
      ]);
    });
  });

  describe('Given comment characters, When parseIniSections', () => {
    it('Then an unquoted hash starts a comment and trailing whitespace is trimmed', () => {
      // Arrange
      const text = configTextFor('a # c');

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(firstValue(result)).toBe('a');
    });

    it.each([
      ['hash', '[test]\n\tab#cd = x\n\tv = ok\n'],
      ['semicolon', '[test]\n\tab;cd = x\n\tv = ok\n'],
    ])('Then a %s comment before the equals sign causes CONFIG_PARSE_ERROR', (_label, text) => {
      // Arrange + Act + Assert — the comment swallows the `=`, landing the line on the
      // valueless-key path; `ab#cd` / `ab;cd` fail the key grammar → git refuses.
      try {
        parseIniSections(text, 'test.cfg');
        expect.unreachable('parseIniSections must throw when comment swallows =');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        expect(err.data).toMatchObject({ line: 2, source: 'test.cfg' });
      }
    });

    it('Then a line with a semicolon before = and a hash after = causes CONFIG_PARSE_ERROR', () => {
      // Arrange — the `;` before `=` swallows the `=`; `a;b` fails the key
      // grammar (semicolon is not alnum/dash) → git refuses the file.
      const text = '[test]\n\ta;b = x # y\n\tv = ok\n';

      // Act + Assert
      try {
        parseIniSections(text, 'test.cfg');
        expect.unreachable('parseIniSections must throw on comment-swallowed = line');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        expect(err.data).toMatchObject({ line: 2, source: 'test.cfg' });
      }
    });

    it('Then an unindented comment-swallowed line causes CONFIG_PARSE_ERROR', () => {
      // Arrange — without indentation the key starts at column 0; the `;` still
      // fails the grammar and git refuses the file with `bad config line N`.
      const text = '[test]\na;b = x # y\nv = ok\n';

      // Act + Assert
      try {
        parseIniSections(text, 'test.cfg');
        expect.unreachable('parseIniSections must throw on unindented comment-swallowed line');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        expect(err.data).toMatchObject({ line: 2, source: 'test.cfg' });
      }
    });
  });

  describe('Given section headers carrying comments and quoted names, When parseIniSections', () => {
    it.each([
      ['hash-then-semicolon', '[test] # c ; d\n\tv = ok\n'],
      ['semicolon-then-hash', '[test] ; c # d\n\tv = ok\n'],
    ])('Then a %s trailing comment is cut at the earliest marker', (_label, text) => {
      // Arrange & Act
      const result = parseIniSections(text);

      // Assert
      expect(result).toEqual([
        { section: 'test', subsection: undefined, entries: [{ key: 'v', value: 'ok' }] },
      ]);
    });

    it('Then a comment after a closed quoted subsection is still cut', () => {
      // Arrange — the quote span must CLOSE at its second `"` so the later
      // `#` is unquoted again and the trailing comment is stripped.
      const text = '[branch "a"] # c\n\tv = ok\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result).toEqual([
        { section: 'branch', subsection: 'a', entries: [{ key: 'v', value: 'ok' }] },
      ]);
    });

    it('Then a hash inside a quoted subsection is not a comment', () => {
      // Arrange
      const text = '[branch "a#b"]\n\tv = ok\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result).toEqual([
        { section: 'branch', subsection: 'a#b', entries: [{ key: 'v', value: 'ok' }] },
      ]);
    });

    it('Then a backslash-escaped quote inside a quoted subsection is decoded and does not close the span', () => {
      // Arrange — `\"` decodes to `"` (not verbatim `\"`); the `#` after it stays
      // inside the span and becomes part of the subsection name, not a comment.
      const text = '[branch "a\\"#b"]\n\tv = ok\n';

      // Act
      const result = parseIniSections(text);

      // Assert
      expect(result).toEqual([
        { section: 'branch', subsection: 'a"#b', entries: [{ key: 'v', value: 'ok' }] },
      ]);
    });
  });

  describe('Given a quoted subsection with escape sequences, When parseIniSections', () => {
    it.each([
      {
        text: '[s "a\\"b"]\n\tk = v\n',
        subsection: 'a"b',
        label: '`\\"` in the subsection is decoded to `"`',
      },
      {
        text: '[s "a\\\\b"]\n\tk = v\n',
        subsection: 'a\\b',
        label: '`\\\\` in the subsection is decoded to `\\`',
      },
      {
        text: '[s "a\\tb"]\n\tk = v\n',
        subsection: 'atb',
        label: '`\\t` (backslash + letter t) is decoded to `t` — no named escapes',
      },
      {
        text: '[s "a]b"]\n\tk = v\n',
        subsection: 'a]b',
        label: 'a literal `]` inside the quoted subsection is content, not the header close',
      },
      {
        text: '[s "a#b"]\n\tk = v\n',
        subsection: 'a#b',
        label: '`#` inside the quoted subsection is content, not a comment',
      },
      {
        text: '[s "a;b"]\n\tk = v\n',
        subsection: 'a;b',
        label: '`;` inside the quoted subsection is content, not a comment',
      },
      {
        text: '[s "a\rb"]\n\tk = v\n',
        subsection: 'a\rb',
        label: 'a raw CR inside the quoted subsection is content',
      },
      {
        text: '[s\t"a"]\n\tk = v\n',
        subsection: 'a',
        label: 'a TAB between the section name and the opening quote is accepted (GIT_SPACE)',
      },
      {
        text: '[s "a"] # trailing comment\n\tk = v\n',
        subsection: 'a',
        label: 'a trailing comment after the closing `]` is stripped',
      },
      {
        text: '[s ""]\n\tk = v\n',
        subsection: '',
        label: 'an empty quoted subsection `""` yields an empty string (not undefined)',
      },
    ])('Then $label', ({ text, subsection }) => {
      // Arrange & Act
      const result = parseIniSections(text);

      // Assert
      expect(result).toEqual([{ section: 's', subsection, entries: [{ key: 'k', value: 'v' }] }]);
    });
  });

  describe('Given a malformed quoted subsection header, When parseIniSections', () => {
    it.each([
      {
        text: '[s "a" x]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's.a' },
        label:
          '`[s "a" x]` — junk after the closing quote — throws CONFIG_PARSE_ERROR with partial `s.a`',
      },
      {
        text: '[s "a" ]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's.a' },
        label:
          '`[s "a" ]` — space before closing `]` — throws CONFIG_PARSE_ERROR with partial `s.a`',
      },
      {
        text: '[s"a"]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's' },
        label: '`[s"a"]` — no space before the quote — throws CONFIG_PARSE_ERROR with partial `s`',
      },
      {
        text: '["a"]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: '' },
        label:
          '`["a"]` — no section, quote directly after `[` — throws CONFIG_PARSE_ERROR with partial `"` empty',
      },
      {
        text: '[s "a]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's.a]' },
        label: '`[s "a]` — unclosed quote — throws CONFIG_PARSE_ERROR with partial `s.a]`',
      },
      {
        text: '[s "a\\"b]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's.a"b]' },
        label:
          '`[s "a\\"b]` — escaped quote then unclosed — throws CONFIG_PARSE_ERROR with partial `s.a"b]`',
      },
      {
        text: '[s "ab\\\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's.ab' },
        label:
          '`[s "ab\\` — dangling backslash at end of line — throws CONFIG_PARSE_ERROR with partial `s.ab`',
      },
      {
        text: '[S "a" x]\n\tk = v\n',
        expectedData: { line: 1, source: 'test-source', partialSectionName: 's.a' },
        label: '`[S "a" x]` — uppercase section — throws with partial `s.a` (section lowercased)',
      },
      {
        text: '[a]\n\tk = v\n[s "bad" x]\n\tw = ok\n',
        expectedData: { line: 3 },
        label: 'a malformed header on line 3 of a multi-line file reports `line: 3`',
      },
    ])('Then $label', ({ text, expectedData }) => {
      // Arrange + Act + Assert
      try {
        parseIniSections(text, 'test-source');
        expect.unreachable('parseIniSections must throw on a malformed quoted subsection header');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        expect(err.data).toMatchObject(expectedData);
      }
    });
  });

  describe('Given a malformed value, When parseIniSections', () => {
    it.each([
      {
        text: '[test]\n\tv = a\\xb\n',
        line: 2,
        label: 'an unknown escape throws CONFIG_PARSE_ERROR with the physical line',
      },
      {
        text: '[a]\nk = ok\n[test]\nv = "good"\nw = "bad\n',
        line: 5,
        label: 'an unclosed quote throws CONFIG_PARSE_ERROR with the physical line',
      },
      {
        text: '[test]\n\tv = a\\\nb\\q\n',
        line: 3,
        label: 'a failure on a continuation line reports the continuation physical line',
      },
    ])('Then $label', ({ text, line }) => {
      // Arrange + Act + Assert
      try {
        parseIniSections(text);
        expect.unreachable('parseIniSections must throw on a malformed value');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        expect(err.data).toMatchObject({ line });
      }
    });

    it('Then the source label is carried when provided', () => {
      // Arrange
      const text = '[test]\n\tv = "bad\n';

      // Act + Assert
      try {
        parseIniSections(text, 'some/config');
        expect.unreachable('parseIniSections must throw on an unclosed quote');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data).toMatchObject({ code: 'CONFIG_PARSE_ERROR', source: 'some/config' });
      }
    });

    it('Then the source label is absent when not provided', () => {
      // Arrange
      const text = '[test]\n\tv = "bad\n';

      // Act + Assert
      try {
        parseIniSections(text);
        expect.unreachable('parseIniSections must throw on an unclosed quote');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        expect(Object.hasOwn(err.data, 'source')).toBe(false);
      }
    });
  });

  describe('Given a malformed .git/config, When readConfig', () => {
    beforeEach(() => {
      __resetConfigCacheForTests();
    });

    it('Then it rejects with CONFIG_PARSE_ERROR carrying the config path as source', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[core]\n\tbare = a\\x\n');

      // Act + Assert
      try {
        await readConfig(ctx);
        expect.unreachable('readConfig must reject on a malformed config');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data).toMatchObject({
          code: 'CONFIG_PARSE_ERROR',
          line: 2,
          source: `${ctx.layout.gitDir}/config`,
        });
      }
    });

    it('Then the rejection is cached (single underlying read)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[core]\n\tbare = "open\n');
      const spy = vi.spyOn(ctx.fs, 'readUtf8');

      // Act
      const first = readConfig(ctx).catch((err: unknown) => err);
      const second = readConfig(ctx).catch((err: unknown) => err);
      const [a, b] = await Promise.all([first, second]);

      // Assert — both rejections come from one read.
      expect((a as TsgitError).data.code).toBe('CONFIG_PARSE_ERROR');
      expect((b as TsgitError).data.code).toBe('CONFIG_PARSE_ERROR');
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Given a malformed local config, When getConfigValue reads scoped sections', () => {
    beforeEach(() => {
      __resetConfigCacheForTests();
      __resetSectionsCacheForTests();
    });

    it('Then the CONFIG_PARSE_ERROR propagates (not swallowed as a missing scope)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = "open\n');

      // Act + Assert
      try {
        await getConfigValue({ ctx, key: 'user.name' });
        expect.unreachable('getConfigValue must reject on a malformed config');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
      }
    });
  });
});

describe('readConfigSections / getConfigValue / getAllConfigValues', () => {
  beforeEach(() => {
    __resetConfigCacheForTests();
    __resetSectionsCacheForTests();
  });

  describe('Given a local config with one [user] section, When readConfigSections runs for scope local', () => {
    it('Then returns one tagged section', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');

      // Act
      const result = await readConfigSections({ ctx, scope: 'local' });

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0]?.scope).toBe('local');
      expect(result[0]?.section.section).toBe('user');
    });
  });

  describe('Given an absent local config, When readConfigSections runs for scope local', () => {
    it('Then returns an empty array (missing file is not an error)', async () => {
      // Arrange
      const ctx = createMemoryContext();

      // Act
      const result = await readConfigSections({ ctx, scope: 'local' });

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given two consecutive readConfigSections calls for the same scope, When the second runs', () => {
    it('Then fs.tryReadUtf8 is called exactly once (cache hit)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');
      const spy = vi.spyOn(ctx.fs, 'tryReadUtf8');

      // Act
      await readConfigSections({ ctx, scope: 'local' });
      await readConfigSections({ ctx, scope: 'local' });

      // Assert
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Given a scoped-cache invalidation between two calls, When the second readConfigSections runs', () => {
    it('Then fs.tryReadUtf8 is called twice (cache miss after invalidate)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');
      const spy = vi.spyOn(ctx.fs, 'tryReadUtf8');

      // Act
      await readConfigSections({ ctx, scope: 'local' });
      invalidateScopedConfigCache(ctx);
      await readConfigSections({ ctx, scope: 'local' });

      // Assert
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe('Given getConfigValue with the key present once, When called', () => {
    it('Then returns { key, value, scope: local }', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');

      // Act
      const result = await getConfigValue({ ctx, key: 'user.name', scope: 'local' });

      // Assert
      expect(result).toEqual({ key: 'user.name', value: 'ada', scope: 'local' });
    });
  });

  describe('Given getConfigValue with the key absent, When called', () => {
    it('Then returns { key, value: undefined } (no scope)', async () => {
      // Arrange
      const ctx = createMemoryContext();

      // Act
      const result = await getConfigValue({ ctx, key: 'user.name', scope: 'local' });

      // Assert
      expect(result).toEqual({ key: 'user.name', value: undefined });
    });
  });

  describe('Given getConfigValue with the key appearing twice in local, When called', () => {
    it('Then throws CONFIG_MULTIPLE_VALUES with requested=read, count=2, scope=local', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n\tname = bob\n');
      let caught: TsgitError | undefined;

      // Act
      try {
        await getConfigValue({ ctx, key: 'user.name', scope: 'local' });
      } catch (err) {
        caught = err as TsgitError;
      }

      // Assert
      expect(caught?.data).toEqual({
        code: 'CONFIG_MULTIPLE_VALUES',
        key: 'user.name',
        count: 2,
        requested: 'read',
        scope: 'local',
      });
    });
  });

  describe('Given getAllConfigValues for a multi-valued key, When called', () => {
    it('Then returns all values in physical order tagged with their scope', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(
        ctx,
        '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\tfetch = +refs/tags/*:refs/tags/*\n',
      );

      // Act
      const result = await getAllConfigValues({
        ctx,
        key: 'remote.origin.fetch',
        scope: 'local',
      });

      // Assert
      expect(result.values).toEqual([
        { value: '+refs/heads/*:refs/remotes/origin/*', scope: 'local' },
        { value: '+refs/tags/*:refs/tags/*', scope: 'local' },
      ]);
    });
  });

  describe('Given getAllConfigValues for an absent key, When called', () => {
    it('Then returns { key, values: [] }', async () => {
      // Arrange
      const ctx = createMemoryContext();

      // Act
      const result = await getAllConfigValues({ ctx, key: 'user.email', scope: 'local' });

      // Assert
      expect(result).toEqual({ key: 'user.email', values: [] });
    });
  });

  describe('Given a valueless key, When getConfigValue', () => {
    it('Then returns { key, value: null, scope } (distinct from absent → value: undefined)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[core]\nbare\n');

      // Act
      const result = await getConfigValue({ ctx, key: 'core.bare', scope: 'local' });

      // Assert
      expect(result).toEqual({ key: 'core.bare', value: null, scope: 'local' });
    });
  });

  describe('Given an absent key, When getConfigValue', () => {
    it('Then returns { key, value: undefined } (distinct from valueless → value: null)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[core]\n');

      // Act
      const result = await getConfigValue({ ctx, key: 'core.bare', scope: 'local' });

      // Assert
      expect(result).toEqual({ key: 'core.bare', value: undefined });
    });
  });

  describe('Given a key with one valued and one valueless occurrence, When getAllConfigValues', () => {
    it('Then values array carries null in physical file order', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(
        ctx,
        '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\tfetch\n',
      );

      // Act
      const result = await getAllConfigValues({
        ctx,
        key: 'remote.origin.fetch',
        scope: 'local',
      });

      // Assert
      expect(result.values).toEqual([
        { value: '+refs/heads/*:refs/remotes/origin/*', scope: 'local' },
        { value: null, scope: 'local' },
      ]);
    });
  });

  describe('Given a populated scoped cache, When __resetSectionsCacheForTests runs between two reads', () => {
    it('Then the cache is cleared so fs.tryReadUtf8 is called again', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');
      const spy = vi.spyOn(ctx.fs, 'tryReadUtf8');

      // Act
      await readConfigSections({ ctx, scope: 'local' });
      __resetSectionsCacheForTests();
      await readConfigSections({ ctx, scope: 'local' });

      // Assert
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe('Given fs.tryReadUtf8 rejects with a TsgitError that is neither FILE_NOT_FOUND nor PERMISSION_DENIED, When readConfigSections reads a single scope', () => {
    it('Then the error propagates (only missing or denied scopes are swallowed as empty)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const boom = new TsgitError({ code: 'NOT_A_DIRECTORY', path: '/repo/.git/config' });
      vi.spyOn(ctx.fs, 'tryReadUtf8').mockRejectedValue(boom);
      let caught: TsgitError | undefined;

      // Act
      try {
        await readConfigSections({ ctx, scope: 'local' });
      } catch (err) {
        caught = err as TsgitError;
      }

      // Assert
      expect(caught?.data).toEqual({ code: 'NOT_A_DIRECTORY', path: '/repo/.git/config' });
    });
  });

  describe('Given fs.stat rejects with a TsgitError that is neither FILE_NOT_FOUND nor PERMISSION_DENIED, When readConfigSections reads a single scope', () => {
    it('Then the error propagates rather than being read as an absent scope file', async () => {
      // Arrange — the mtime-staleness stat, not the content read, is what
      // `scopeFileMtimeKey` guards: only FILE_NOT_FOUND/PERMISSION_DENIED
      // there mean "treat as absent"; anything else must still abort.
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');
      const boom = new TsgitError({ code: 'NOT_A_DIRECTORY', path: `${ctx.layout.gitDir}/config` });
      vi.spyOn(ctx.fs, 'stat').mockRejectedValue(boom);
      let caught: TsgitError | undefined;

      // Act
      try {
        await readConfigSections({ ctx, scope: 'local' });
      } catch (err) {
        caught = err as TsgitError;
      }

      // Assert
      expect(caught?.data).toEqual({
        code: 'NOT_A_DIRECTORY',
        path: `${ctx.layout.gitDir}/config`,
      });
    });
  });

  describe('Given a memory adapter whose system config path is unresolved, When readConfigSections merges every scope', () => {
    it('Then the system scope is silently skipped and the available scopes still surface', async () => {
      // Arrange — an empty system path makes resolveScopePath raise CONFIG_SYSTEM_PATH_UNRESOLVED.
      const ctx = createMemoryContext({ systemConfig: '' });
      await seed(ctx, '[user]\n\tname = ada\n');

      // Act
      const result = await readConfigSections({ ctx });

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0]?.scope).toBe('local');
      expect(result[0]?.section.section).toBe('user');
    });
  });

  describe('Given a key present only in local, When getConfigValue reads an explicit empty scope', () => {
    it('Then only that scope is consulted (absent), never a merge that would surface the local value', async () => {
      // Arrange — user.name lives in local; the global scope is empty on the memory adapter.
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = ada\n');

      // Act
      const result = await getConfigValue({ ctx, key: 'user.name', scope: 'global' });

      // Assert
      expect(result).toEqual({ key: 'user.name', value: undefined });
    });
  });

  describe('Given a layout carrying a format refusal', () => {
    describe('When readConfigSections runs with no scope', () => {
      it('Then local and worktree contribute nothing to the merge', async () => {
        // Arrange — worktree scope is genuinely active (extensions.worktreeConfig = true) so
        // its exclusion below is provably the guard's doing, not pre-existing inactivity.
        const ctx = createMemoryContext();
        await seed(ctx, '[extensions]\n\tworktreeConfig = true\n[user]\n\tname = ada\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config.worktree`,
          '[user]\n\temail = wt@example.com\n',
        );

        // Act
        const result = await readConfigSections({ ctx: rejectedCtx(ctx) });

        // Assert
        const scopes = result.map(({ scope }) => scope);
        expect(scopes).not.toContain('local');
        expect(scopes).not.toContain('worktree');
      });
    });

    describe('When readConfigSections runs with an explicit scope of global or system', () => {
      it.each(['global', 'system'] as const)(
        'Then scope %s is untouched by the guard — it still resolves without the new reason',
        async (scope) => {
          // Arrange — the guard names only 'local'/'worktree'; the memory adapter's global/
          // system paths fall outside its rootDir, so a genuinely-scoped guard never fires
          // here and the read resolves to empty rather than raising the new reason.
          const ctx = rejectedCtx(createMemoryContext());
          let caught: TsgitError | undefined;

          // Act
          let result: unknown;
          try {
            result = await readConfigSections({ ctx, scope });
          } catch (err) {
            caught = err as TsgitError;
          }

          // Assert
          expect(caught).toBeUndefined();
          expect(result).toEqual([]);
        },
      );
    });

    describe('When readConfigSections runs with scope local', () => {
      it('Then it raises CONFIG_SCOPE_NOT_AVAILABLE naming the scope and the reason', async () => {
        // Arrange
        const ctx = rejectedCtx(createMemoryContext());
        let caught: TsgitError | undefined;

        // Act
        try {
          await readConfigSections({ ctx, scope: 'local' });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({
          code: 'CONFIG_SCOPE_NOT_AVAILABLE',
          scope: 'local',
          reason: 'repository-not-accepted',
        });
      });
    });

    describe('When readConfigSections runs with scope worktree', () => {
      it('Then it raises CONFIG_SCOPE_NOT_AVAILABLE naming the scope and the reason', async () => {
        // Arrange — worktreeConfig is not even active locally; the guard must still fire
        // FIRST, ahead of the scope's own activity check, and report the rejection reason.
        const ctx = rejectedCtx(createMemoryContext());
        let caught: TsgitError | undefined;

        // Act
        try {
          await readConfigSections({ ctx, scope: 'worktree' });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({
          code: 'CONFIG_SCOPE_NOT_AVAILABLE',
          scope: 'worktree',
          reason: 'repository-not-accepted',
        });
      });
    });
  });

  describe('Given a layout with no format refusal', () => {
    describe('When readConfigSections runs with scope local', () => {
      it('Then local still reads its sections (a mutant that drops the predicate must die)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n\tname = ada\n');

        // Act
        const result = await readConfigSections({ ctx, scope: 'local' });

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.scope).toBe('local');
      });
    });
  });

  describe('Given a planted [core] bare value and a layout carrying untrusted', () => {
    describe('When readConfig runs', () => {
      it('Then it resolves empty and never reads the config file', async () => {
        // Arrange
        const base = untrustedCtx(createMemoryContext());
        await seed(base, '[core]\n\tbare = true\n');
        const { ctx, reads } = withReadCounter(base);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result).toEqual({});
        expect(reads).toEqual([]);
      });
    });

    describe('When findFirstInvalidBoolean runs on core.bare', () => {
      it('Then it resolves undefined and never reads the config file', async () => {
        // Arrange — a malformed value would refuse if the file were read at all.
        const base = untrustedCtx(createMemoryContext());
        await seed(base, '[core]\n\tbare = banana\n');
        const { ctx, reads } = withReadCounter(base);

        // Act
        const result = await findFirstInvalidBoolean(ctx, 'core', undefined, ['bare']);

        // Assert
        expect(result).toBeUndefined();
        expect(reads).toEqual([]);
      });
    });
  });

  describe('Given a planted [core] bare value and a layout carrying implicitBare', () => {
    describe('When readConfig runs', () => {
      it('Then it resolves empty and never reads the config file', async () => {
        // Arrange
        const base = implicitBareCtx(createMemoryContext());
        await seed(base, '[core]\n\tbare = true\n');
        const { ctx, reads } = withReadCounter(base);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result).toEqual({});
        expect(reads).toEqual([]);
      });
    });

    describe('When findFirstInvalidBoolean runs on core.bare', () => {
      it('Then it resolves undefined and never reads the config file', async () => {
        // Arrange — a malformed value would refuse if the file were read at all.
        const base = implicitBareCtx(createMemoryContext());
        await seed(base, '[core]\n\tbare = banana\n');
        const { ctx, reads } = withReadCounter(base);

        // Act
        const result = await findFirstInvalidBoolean(ctx, 'core', undefined, ['bare']);

        // Assert
        expect(result).toBeUndefined();
        expect(reads).toEqual([]);
      });
    });
  });
});

describe('primitives/config-read valueless keys', () => {
  describe('parseIniSections — valueless entry tokenisation', () => {
    describe('Given [a]\\n\\tkey\\n, When parseIniSections', () => {
      it('Then one entry with key and value null', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tkey\n');

        // Assert
        expect(result).toEqual([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: null }] },
        ]);
      });
    });

    describe('Given a valueless key with trailing or leading whitespace variations, When parseIniSections', () => {
      it.each([
        { input: '[a]\n\tkey   \n', key: 'key', label: 'value is null (trailing spaces accepted)' },
        { input: '[a]\n\tkey\t\n', key: 'key', label: 'value is null (trailing tab accepted)' },
        { input: '[a]\n\tkey\r\n', key: 'key', label: 'value is null (CR at EOL accepted)' },
        {
          input: '[a]\n   key\n',
          key: 'key',
          label: 'value is null (leading whitespace accepted)',
        },
        {
          input: '[a]\n\tWith-CAPS\n',
          key: 'With-CAPS',
          label: 'key case is preserved and value is null',
        },
        { input: '[a]\nkey', key: 'key', label: 'value is null (no trailing newline accepted)' },
      ])('Then $label', ({ input, key }) => {
        // Arrange & Act
        const result = parseIniSections(input);

        // Assert
        expect(result[0]?.entries).toEqual([{ key, value: null }]);
      });
    });
  });

  describe('parseIniSections — refusal matrix', () => {
    describe('Given a key line that violates the key grammar, When parseIniSections', () => {
      it.each([
        { text: '[a]\nkey ; c\n', label: 'inline semicolon comment (key ; c)' },
        { text: '[a]\nkey # c\n', label: 'inline hash comment (key # c)' },
        { text: '[a]\nbad!key\n', label: 'exclamation (bad!key)' },
        { text: '[a]\n9key\n', label: 'digit-first key (9key)' },
        { text: '[a]\n-key\n', label: 'dash-first key (-key)' },
        { text: '[a]\nunder_score\n', label: 'underscore (under_score)' },
        { text: '[a]\nkey\r \n', label: 'lone CR before trailing space (key\\r )' },
        { text: '[a]\n\tab#cd = x\n', label: 'a comment swallowing the = (ab#cd = x)' },
      ])('Then throws CONFIG_PARSE_ERROR with line 2 and the source ($label)', ({ text }) => {
        // Arrange + Act + Assert
        try {
          parseIniSections(text, 'test.cfg');
          expect.unreachable('must throw on a key that violates the grammar');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          expect(err.data).toMatchObject({ line: 2, source: 'test.cfg' });
        }
      });
    });
  });

  describe('parseIniSections — leniency preserved', () => {
    describe('Given a valid valueless key before any section (orphan), When parseIniSections', () => {
      it('Then the orphan records under the empty section ahead of the named section', () => {
        // Arrange & Act
        const result = parseIniSections('key\n[a]\n\tv = ok\n');

        // Assert
        expect(result).toEqual([
          { section: '', subsection: undefined, entries: [{ key: 'key', value: null }] },
          { section: 'a', subsection: undefined, entries: [{ key: 'v', value: 'ok' }] },
        ]);
      });
    });

    describe('Given `[a] key` on a header line followed by a body entry, When parseIniSections', () => {
      it('Then the header opens a section and the same-line valueless key joins the body entry', () => {
        // Arrange + Act — `[a] key` is a header `[a]` plus a same-line valueless entry;
        // the following `v = ok` lands in the same re-opened section.
        const result = parseIniSections('[a]\n[a] key\n\tv = ok\n');

        // Assert — first `[a]` is empty; the second carries the same-line key and `v`.
        expect(result).toEqual([
          { section: 'a', subsection: undefined, entries: [] },
          {
            section: 'a',
            subsection: undefined,
            entries: [
              { key: 'key', value: null },
              { key: 'v', value: 'ok' },
            ],
          },
        ]);
      });
    });

    describe('Given a full-line comment, When parseIniSections', () => {
      it('Then skipped and no throw', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n# comment\n\tv = ok\n');

        // Assert
        expect(result).toEqual([
          { section: 'a', subsection: undefined, entries: [{ key: 'v', value: 'ok' }] },
        ]);
      });
    });

    describe('Given a blank line, When parseIniSections', () => {
      it('Then skipped and no throw', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\n\tv = ok\n');

        // Assert
        expect(result).toEqual([
          { section: 'a', subsection: undefined, entries: [{ key: 'v', value: 'ok' }] },
        ]);
      });
    });
  });

  describe('readConfig — bool semantics via valueless keys', () => {
    beforeEach(() => {
      __resetConfigCacheForTests();
    });

    describe('Given [core]\\nbare (valueless), When readConfig', () => {
      it('Then core.bare is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\nbare\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(true);
      });
    });

    describe('Given [core]\\nsparsecheckout (valueless), When readConfig', () => {
      it('Then core.sparseCheckout is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\nsparsecheckout\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.sparseCheckout).toBe(true);
      });
    });

    describe('Given [core]\\nlogallrefupdates (valueless), When readConfig', () => {
      it('Then core.logAllRefUpdates is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\nlogallrefupdates\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.logAllRefUpdates).toBe(true);
      });
    });

    describe('Given [core]\\nbare = (empty value), When readConfig', () => {
      it('Then core.bare is false (empty string is falsy)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\nbare =\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(false);
      });
    });
  });

  describe('readConfig — string-typed fields skip valueless entries', () => {
    beforeEach(() => {
      __resetConfigCacheForTests();
    });

    describe('Given [user]\\nname\\nemail = e, When readConfig', () => {
      it('Then user is undefined (valueless name skipped, pair incomplete)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\nname\nemail = e\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.user).toBeUndefined();
      });
    });

    describe('Given [remote "o"]\\nurl\\nfetch (both valueless), When readConfig', () => {
      it('Then remote o has no url and no fetch entries', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "o"]\nurl\nfetch\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        const remote = result.remote?.get('o');
        expect(remote?.url).toBeUndefined();
        expect(remote?.fetch).toBeUndefined();
      });
    });

    describe('Given [merge "d"]\\ndriver (valueless), When readConfig', () => {
      it('Then merge driver d has no driver field (valueless string skipped)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[merge "d"]\ndriver\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — the section is present but driver (string field) skips null
        expect(result.merge?.get('d')?.driver).toBeUndefined();
      });
    });

    describe('Given [submodule "s"]\\nactive (valueless bool), When readConfig', () => {
      it('Then submodule s has active true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[submodule "s"]\nactive\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.submodule?.get('s')?.active).toBe(true);
      });
    });

    describe('Given [remote "o"]\\npromisor (valueless bool), When readConfig', () => {
      it('Then remote o has promisor true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "o"]\nurl = u\npromisor\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.remote?.get('o')?.promisor).toBe(true);
      });
    });

    describe('Given [branch "b"]\\nremote\\nmerge (both valueless), When readConfig', () => {
      it('Then branch b has neither remote nor merge (valueless strings skipped)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[branch "b"]\nremote\nmerge\n');

        // Act
        const result = await readConfig(ctx);

        // Assert — the section is present but both string fields skip null
        expect(result.branch?.get('b')?.remote).toBeUndefined();
        expect(result.branch?.get('b')?.merge).toBeUndefined();
      });
    });
  });
});

describe('primitives/config-read tokenizeConfig', () => {
  describe('Given a simple section with one entry, When tokenizeConfig', () => {
    it('Then returns a header token followed by an entry token with correct span', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tkey = v\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'key', value: 'v', startLine: 1, endLine: 2 },
      ]);
    });
  });

  describe('Given a backslash continuation, When tokenizeConfig', () => {
    it('Then the entry spans both physical lines with the joined value', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tkey = one\\\n   two\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'key', value: 'one   two', startLine: 1, endLine: 3 },
      ]);
    });
  });

  describe('Given chained backslash continuations, When tokenizeConfig', () => {
    it('Then the entry spans all physical lines with endLine equal to the last continuation plus one', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tkey = one\\\n   two\\\n   three\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'key', value: 'one   two   three', startLine: 1, endLine: 4 },
      ]);
    });
  });

  describe('Given a quoted continuation, When tokenizeConfig', () => {
    it('Then the entry spans both physical lines with the concatenated quoted value', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tkey = "one\\\n   two"\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'key', value: 'one   two', startLine: 1, endLine: 3 },
      ]);
    });
  });

  describe('Given a backslash inside a trailing comment, When tokenizeConfig', () => {
    it('Then the backslash is not a continuation and the next line is a separate entry', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tkey = one # c\\\n\tnext = x\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'key', value: 'one', startLine: 1, endLine: 2 },
        { kind: 'entry', key: 'next', value: 'x', startLine: 2, endLine: 3 },
      ]);
    });
  });

  describe('Given a continuation tail that looks like a key line, When tokenizeConfig', () => {
    it('Then the tail is value content and only the real url entry is emitted', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tnote = first\\\n\turl = fake\n\turl = real\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'note', value: 'first\turl = fake', startLine: 1, endLine: 3 },
        { kind: 'entry', key: 'url', value: 'real', startLine: 3, endLine: 4 },
      ]);
    });
  });

  describe('Given a continuation tail that looks like a section header, When tokenizeConfig', () => {
    it('Then only one header token is emitted and note spans both physical lines', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tnote = v\\\n[x]\n\tkey = old\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'note', value: 'v[x]', startLine: 1, endLine: 3 },
        { kind: 'entry', key: 'key', value: 'old', startLine: 3, endLine: 4 },
      ]);
    });
  });

  describe('Given blank lines and comment lines, When tokenizeConfig', () => {
    it('Then blank lines emit blank tokens and comment lines emit comment tokens', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\n# c\n   ; c\n   \n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'blank', line: 1 },
        { kind: 'comment', line: 2 },
        { kind: 'comment', line: 3 },
        { kind: 'blank', line: 4 },
      ]);
    });
  });

  describe('Given a header with or without an inline comment, When tokenizeConfig', () => {
    it('Then hasComment is true when an unquoted inline comment is present and false otherwise', () => {
      // Arrange & Act
      const withComment = tokenizeConfig('[a] # note\n');
      const withSemicolonComment = tokenizeConfig('[a] ; note\n');
      const withoutComment = tokenizeConfig('[a]\n');
      const quotedHash = tokenizeConfig('[a "x#y"]\n');

      // Assert
      expect((withComment[0] as Extract<ConfigToken, { kind: 'header' }>).hasComment).toBe(true);
      expect((withSemicolonComment[0] as Extract<ConfigToken, { kind: 'header' }>).hasComment).toBe(
        true,
      );
      expect((withoutComment[0] as Extract<ConfigToken, { kind: 'header' }>).hasComment).toBe(
        false,
      );
      expect((quotedHash[0] as Extract<ConfigToken, { kind: 'header' }>).hasComment).toBe(false);
    });
  });

  describe('Given a not-header body line starting with [ (`[half`), When tokenizeConfig', () => {
    it('Then it refuses with CONFIG_PARSE_ERROR on its physical line like git', () => {
      // Arrange + Act + Assert — `[half` is not a valid header and has no key char at column 0,
      // so git refuses it (bad config line 2); the parser must not skip it.
      try {
        tokenizeConfig('[a]\n\t[half\n');
        expect.unreachable('tokenizeConfig must refuse a bracket-shaped non-header line');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        if (err.data.code === 'CONFIG_PARSE_ERROR') {
          expect(err.data.line).toBe(2);
        }
      }
    });
  });

  describe('Given a valueless entry, When tokenizeConfig', () => {
    it('Then the entry token has a null value and a single-line span', () => {
      // Arrange & Act
      const result = tokenizeConfig('[a]\n\tkey\n');

      // Assert
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'key', value: null, startLine: 1, endLine: 2 },
      ]);
    });
  });

  describe('Given a line whose key is missing (`\\t= v`), When tokenizeConfig', () => {
    it('Then it refuses with CONFIG_PARSE_ERROR on its physical line (no key char before `=`)', () => {
      // Arrange
      const input = '[a]\n\t= v\n';

      // Act + Assert — the key scanner requires an alpha first char
      try {
        tokenizeConfig(input);
        expect.unreachable('tokenizeConfig must refuse a line with no key');
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
        if (err.data.code === 'CONFIG_PARSE_ERROR') {
          expect(err.data.line).toBe(2);
        }
      }
    });
  });

  describe('Given an orphan entry before any header, When tokenizeConfig', () => {
    it('Then the orphan entry token precedes the header token and parseIniSections records the orphan section', () => {
      // Arrange
      const input = 'key = v\n[a]\n';

      // Act
      const tokens = tokenizeConfig(input);
      const sections = parseIniSections(input);

      // Assert
      expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'entry', key: 'key', value: 'v', startLine: 0, endLine: 1 },
        { kind: 'header', section: 'a', subsection: undefined, line: 1, hasComment: false },
      ]);
      // fold parity: the orphan entry records under the empty section, ahead of [a]
      expect(sections).toEqual<ReadonlyArray<IniSection>>([
        { section: '', subsection: undefined, entries: [{ key: 'key', value: 'v' }] },
        { section: 'a', subsection: undefined, entries: [] },
      ]);
    });
  });

  describe('Given text with a single trailing newline versus two trailing newlines, When tokenizeConfig', () => {
    it('Then the LF terminator emits no token but a second blank line does emit a blank token', () => {
      // Arrange & Act
      const singleNewline = tokenizeConfig('[a]\n');
      const doubleNewline = tokenizeConfig('[a]\n\n');

      // Assert
      expect(singleNewline).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
      ]);
      expect(doubleNewline).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'blank', line: 1 },
      ]);
    });
  });

  describe('Given a continuation that consumes the EOF terminator, When tokenizeConfig', () => {
    it('Then the entry endLine equals the split-array length pinning the exclusive-end contract at EOF', () => {
      // Arrange
      const input = '[a]\n\tk = v\\\n';

      // Act
      const result = tokenizeConfig(input);

      // Assert
      const lines = input.split('\n');
      expect(result).toEqual<ReadonlyArray<ConfigToken>>([
        { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
        { kind: 'entry', key: 'k', value: 'v', startLine: 1, endLine: lines.length },
      ]);
    });
  });

  describe('Given a malformed section header', () => {
    describe('When tokenizeConfig parses it', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1 and the partial section name', () => {
        // Arrange + Act + Assert
        try {
          tokenizeConfig('[s "a" x]\n\tk = v\n');
          expect.unreachable('tokenizeConfig must refuse a malformed header');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          expect(err.data).toMatchObject({ line: 1, partialSectionName: 's.a' });
        }
      });
    });
  });

  describe('Given a bad key line under a valid header', () => {
    describe('When tokenizeConfig parses it', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        try {
          tokenizeConfig('[a]\nbad!key\n');
          expect.unreachable('tokenizeConfig must refuse a bad key line');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          expect(err.data).toMatchObject({ line: 2 });
        }
      });
    });
  });

  describe('Given an entry value with an unclosed quote', () => {
    describe('When tokenizeConfig parses it', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        try {
          tokenizeConfig('[a]\nk = "unclosed\n');
          expect.unreachable('tokenizeConfig must refuse an unclosed quote');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
          expect(err.data).toMatchObject({ line: 2 });
        }
      });
    });
  });

  describe('Given a malformed header and a source label', () => {
    describe('When tokenizeConfig and parseIniSections parse it', () => {
      it('Then both errors carry the source label', () => {
        // Arrange
        const source = 'my-config';

        // Act + Assert — tokenizeConfig carries the source label
        try {
          tokenizeConfig('[s "a" x]\n\tk = v\n', source);
          expect.unreachable('tokenizeConfig must refuse a malformed header');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data).toMatchObject({ code: 'CONFIG_PARSE_ERROR', source });
        }

        // Act + Assert — parseIniSections carries the same source label
        try {
          parseIniSections('[s "a" x]\n\tk = v\n', source);
          expect.unreachable('parseIniSections must refuse a malformed header');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data).toMatchObject({ code: 'CONFIG_PARSE_ERROR', source });
        }
      });
    });
  });
});

describe('Given a config with valueless/valued entries', () => {
  describe('When findFirstValuelessEntry', () => {
    it('Then returns the valueless entry for a matching key (step 2: single valueless key)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname\n\temail = a@b.c\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result?.key).toBe('user.name');
      expect(result?.line).toBe(2);
      expect(result?.source).toBe(`${ctx.layout.gitDir}/config`);
    });

    it('Then returns undefined when all keys are valued (step 3: valued only)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = Ada\n\temail = a@b.c\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns undefined when the key is absent (step 4: key absent)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\temail = a@b.c\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns undefined when config is empty (step 4: empty config)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns undefined when config file does not exist (step 4: missing file)', async () => {
      // Arrange
      const ctx = createMemoryContext();

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns the valueless email when name is valued (step 5: file-order, valued name)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname = Ada\n\temail\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result?.key).toBe('user.email');
      expect(result?.line).toBe(3);
    });

    it('Then returns the first valueless when name appears before email (step 6: both valueless, name earlier)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tname\n\temail\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result?.key).toBe('user.name');
      expect(result?.line).toBe(2);
    });

    it('Then returns the first valueless when email appears before name (step 7: discriminator — file-position order)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\temail\n\tname\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result?.key).toBe('user.email');
      expect(result?.line).toBe(2);
    });

    it('Then matches the key case-insensitively and returns canonical lower-case (step 8)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tNAME\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name']);

      // Assert
      expect(result?.key).toBe('user.name');
      expect(result?.line).toBe(2);
    });

    it('Then does not match entries under the wrong section (step 9: negative scoping)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[other]\n\tname\n[user]\n\temail = a@b.c\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns the entry only under the correct section (step 9: positive scoping)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[other]\n\tname\n[user]\n\tname\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name']);

      // Assert
      expect(result?.key).toBe('user.name');
      expect(result?.line).toBe(4);
    });

    it('Then returns the full qualified key including subsection (step 10: subsection match)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[remote "origin"]\n\turl\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'remote', 'origin', ['url']);

      // Assert
      expect(result?.key).toBe('remote.origin.url');
      expect(result?.line).toBe(2);
      expect(result?.source).toBe(`${ctx.layout.gitDir}/config`);
    });

    it('Then returns undefined when subsection does not match (step 10: subsection mismatch)', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[remote "origin"]\n\turl\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'remote', 'other', ['url']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then matches the subsection case-sensitively (a differing case does not match)', async () => {
      // Arrange — git subsection names are case-SENSITIVE, unlike section names.
      const ctx = createMemoryContext();
      await seed(ctx, '[remote "Origin"]\n\turl\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'remote', 'origin', ['url']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns undefined for a valueless target key that appears before any section header', async () => {
      // Arrange — a pre-header bare key must NOT match: inSection starts false
      // and is only set to true when a matching [section] header is seen.
      // Mutant (inSection=true) would wrongly return the pre-header entry.
      const ctx = createMemoryContext();
      await seed(ctx, '\tname\n[user]\n\temail = a@b.c\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then returns undefined for a valueless non-target key under the matching section', async () => {
      // Arrange — a valueless key that is NOT in the requested key set must be
      // skipped. Mutant (!keySet.has → false) would wrongly return it.
      const ctx = createMemoryContext();
      await seed(ctx, '[user]\n\tfoo\n\temail = a@b.c\n');

      // Act
      const result = await findFirstValuelessEntry(ctx, 'user', undefined, ['name', 'email']);

      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('Given a section with valueless/valued entries across subsections', () => {
  describe('When findFirstValuelessInSection scans every subsection of the section', () => {
    it('Then it reports a valueless key in the only subsection with its verbatim subsection', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, '[merge "custom"]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result?.key).toBe('merge.custom.driver');
      expect(result?.line).toBe(2);
      expect(result?.source).toBe(`${ctx.layout.gitDir}/config`);
    });

    it('Then it reports the earlier-by-line key across two subsections with its verbatim subsection', async () => {
      // Arrange — name valueless at line 2 (subsection zzz), driver valueless at
      // line 4 (subsection aaa); the earlier line wins regardless of lexical order.
      const ctx = createMemoryContext();
      await seed(ctx, '[merge "zzz"]\n\tname\n[merge "aaa"]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result?.key).toBe('merge.zzz.name');
      expect(result?.line).toBe(2);
    });

    it('Then it does not report a valueless key under a non-matching section', async () => {
      // Arrange — the valueless key sits under [other], not [merge].
      const ctx = createMemoryContext();
      await seed(ctx, '[other "custom"]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then it does not report an empty-string (valued) key, only a null one', async () => {
      // Arrange — `driver = ` is valued (empty string), not valueless.
      const ctx = createMemoryContext();
      await seed(ctx, '[merge "custom"]\n\tdriver = \n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then it does not report a valueless non-target key under a matching subsection', async () => {
      // Arrange — `recursive` is not in the requested key set.
      const ctx = createMemoryContext();
      await seed(ctx, '[merge "custom"]\n\trecursive\n\tdriver = mycmd\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then it lower-cases the section and key but keeps the subsection verbatim', async () => {
      // Arrange — section/key matched case-insensitively; subsection case preserved.
      const ctx = createMemoryContext();
      await seed(ctx, '[Merge "Custom"]\n\tDRIVER\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result?.key).toBe('merge.Custom.driver');
      expect(result?.line).toBe(2);
    });

    it('Then a flat (no-subsection) section key has no subsection segment', async () => {
      // Arrange — a flat `[merge]` (no subsection) holding a valueless `driver`; the
      // qualified key omits the subsection segment (`merge.driver`, not `merge..driver`).
      const ctx = createMemoryContext();
      await seed(ctx, '[merge]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert
      expect(result?.key).toBe('merge.driver');
      expect(result?.line).toBe(2);
    });

    it('Then requireSubsection skips a subsectionless valueless key (inert to git)', async () => {
      // Arrange — git's merge-driver keys are only meaningful under a subsection, so a
      // subsectionless `[merge] driver` is inert; requireSubsection must not report it.
      const ctx = createMemoryContext();
      await seed(ctx, '[merge]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name'], {
        requireSubsection: true,
      });

      // Assert
      expect(result).toBeUndefined();
    });

    it('Then requireSubsection still reports a subsectioned valueless key', async () => {
      // Arrange — a subsectioned valueless driver IS git's death; requireSubsection keeps it.
      const ctx = createMemoryContext();
      await seed(ctx, '[merge "custom"]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name'], {
        requireSubsection: true,
      });

      // Assert
      expect(result?.key).toBe('merge.custom.driver');
    });

    it('Then it ignores a matching valueless key that precedes any header (orphan)', async () => {
      // Arrange — a valueless `driver` in the orphan region (before any header) must
      // not be reported; only the one under the real [merge "custom"] header counts.
      const ctx = createMemoryContext();
      await seed(ctx, 'driver\n[merge "custom"]\n\tdriver\n');

      // Act
      const result = await findFirstValuelessInSection(ctx, 'merge', ['driver', 'name']);

      // Assert — the orphan key at line 1 is skipped; the [merge "custom"] key at line 3 wins.
      expect(result?.key).toBe('merge.custom.driver');
      expect(result?.line).toBe(3);
    });
  });
});

describe('Char-wise same-line, orphan, and key-grammar config parsing', () => {
  const headerToken = (
    section: string,
    subsection: string | undefined,
    line: number,
  ): ConfigToken => ({ kind: 'header', section, subsection, line, hasComment: false });

  const assertParseConfigRefuses = (input: string, line: number): void => {
    try {
      parseIniSections(input, 'test.cfg');
      expect.unreachable(`must throw CONFIG_PARSE_ERROR on line ${line}`);
    } catch (err) {
      if (!(err instanceof TsgitError)) throw err;
      expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
      if (err.data.code === 'CONFIG_PARSE_ERROR') {
        expect(err.data.line).toBe(line);
        expect(err.data.source).toBe('test.cfg');
      }
    }
  };

  describe('header and entry on the same physical line', () => {
    describe('Given `[a] key = v`, When tokenizeConfig', () => {
      it('Then a header token is followed by a shared-line entry token and the section records a.key = v', () => {
        // Arrange & Act
        const tokens = tokenizeConfig('[a] key = v\n');
        const sections = parseIniSections('[a] key = v\n');

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          {
            kind: 'entry',
            key: 'key',
            value: 'v',
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 4,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'v' }] },
        ]);
      });
    });

    describe('Given `[a] key` (valueless same-line), When tokenizeConfig', () => {
      it('Then a shared-line valueless entry token follows the header', () => {
        // Arrange & Act
        const tokens = tokenizeConfig('[a] key\n');
        const sections = parseIniSections('[a] key\n');

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          {
            kind: 'entry',
            key: 'key',
            value: null,
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 4,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: null }] },
        ]);
      });
    });

    describe('Given `[a]key=v` (no gap after the bracket), When tokenizeConfig', () => {
      it('Then the shared-line entry starts right after the bracket and records a.key = v', () => {
        // Arrange & Act
        const tokens = tokenizeConfig('[a]key=v\n');
        const sections = parseIniSections('[a]key=v\n');

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          {
            kind: 'entry',
            key: 'key',
            value: 'v',
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 3,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'v' }] },
        ]);
      });
    });

    describe('Given `[a]\\tkey = v` (TAB gap after the bracket), When parseIniSections', () => {
      it('Then a.key = v is recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\tkey = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'v' }] },
        ]);
      });
    });

    describe('Given `[a "s"] key = v` (subsectioned header + same-line entry), When tokenizeConfig', () => {
      it('Then the shared-line entry starts past the closing quote+bracket and records a.s.key = v', () => {
        // Arrange & Act
        const tokens = tokenizeConfig('[a "s"] key = v\n');
        const sections = parseIniSections('[a "s"] key = v\n');

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', 's', 0),
          {
            kind: 'entry',
            key: 'key',
            value: 'v',
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 8,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: 's', entries: [{ key: 'key', value: 'v' }] },
        ]);
      });
    });

    describe('Given `[a]key` (no gap, valueless), When parseIniSections', () => {
      it('Then a.key valueless is recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a]key\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: null }] },
        ]);
      });
    });

    describe('Given `[a] key=` (empty value), When parseIniSections', () => {
      it('Then a.key records the empty string distinct from valueless', () => {
        // Arrange & Act
        const result = parseIniSections('[a] key=\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: '' }] },
        ]);
      });
    });

    describe('Given `[a] key = v\\n\\tk2 = v2` (same-line entry then a following entry), When parseIniSections', () => {
      it('Then both a.key = v and a.k2 = v2 are recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a] key = v\n\tk2 = v2\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          {
            section: 'a',
            subsection: undefined,
            entries: [
              { key: 'key', value: 'v' },
              { key: 'k2', value: 'v2' },
            ],
          },
        ]);
      });
    });

    describe('Given `[a] key = a=b` (first `=` splits, rest is value), When parseIniSections', () => {
      it('Then a.key records the value a=b', () => {
        // Arrange & Act
        const result = parseIniSections('[a] key = a=b\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'a=b' }] },
        ]);
      });
    });

    describe('Given `[a]  key  =  v` (surrounding spaces), When parseIniSections', () => {
      it('Then a.key = v is recorded with the value trimmed', () => {
        // Arrange & Act
        const result = parseIniSections('[a]  key  =  v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'v' }] },
        ]);
      });
    });

    describe('Given `[a] key = one\\\\\\n  two` (same-line continuation), When tokenizeConfig', () => {
      it('Then the shared-line entry spans onto the next physical line with value one␣␣two', () => {
        // Arrange
        const input = '[a] key = one\\\n  two\n';

        // Act
        const tokens = tokenizeConfig(input);
        const sections = parseIniSections(input);

        // Assert — endLine crosses the physical line boundary
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          {
            kind: 'entry',
            key: 'key',
            value: 'one  two',
            startLine: 0,
            endLine: 2,
            sharesHeaderLine: true,
            startCol: 4,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'one  two' }] },
        ]);
      });
    });

    describe('Given `[a] key = v\\r` (CRLF line), When parseIniSections', () => {
      it('Then a.key = v is recorded ignoring the trailing CR', () => {
        // Arrange & Act
        const result = parseIniSections('[a] key = v\r\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: 'v' }] },
        ]);
      });
    });

    describe('Given `[a] # c` (same-line comment after header), When tokenizeConfig', () => {
      it('Then only the header token is emitted with no entry', () => {
        // Arrange & Act
        const tokens = tokenizeConfig('[a] # c\n');
        const sections = parseIniSections('[a] # c\n');

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: true },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
        ]);
      });
    });

    describe('Given `[a] ; c` (same-line semicolon comment), When tokenizeConfig', () => {
      it('Then only the header token is emitted with no entry', () => {
        // Arrange & Act
        const result = tokenizeConfig('[a] ; c\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<ConfigToken>>([
          { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: true },
        ]);
      });
    });
  });

  describe('chained section headers on one physical line', () => {
    describe('Given `[a][b]\\nx=1` (chain then body entry), When tokenizeConfig', () => {
      it('Then two header tokens at line 0 precede the body entry recorded under the last section', () => {
        // Arrange
        const input = '[a][b]\nx=1\n';

        // Act
        const tokens = tokenizeConfig(input);
        const sections = parseIniSections(input);

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          headerToken('b', undefined, 0),
          { kind: 'entry', key: 'x', value: '1', startLine: 1, endLine: 2 },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: undefined, entries: [{ key: 'x', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a][b]k=1` (chain then same-line entry, no gap), When tokenizeConfig', () => {
      it('Then the same-line entry shares the last header line and records b.k = 1', () => {
        // Arrange
        const input = '[a][b]k=1\n';

        // Act
        const tokens = tokenizeConfig(input);
        const sections = parseIniSections(input);

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          headerToken('b', undefined, 0),
          {
            kind: 'entry',
            key: 'k',
            value: '1',
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 6,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a] [b] k=1` (chain with gaps then same-line entry), When parseIniSections', () => {
      it('Then b.k = 1 is recorded under the last section', () => {
        // Arrange & Act
        const result = parseIniSections('[a] [b] k=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a][b][c] k=1` (three-header chain then same-line entry), When tokenizeConfig', () => {
      it('Then three header tokens at line 0 precede the entry recorded under the last section', () => {
        // Arrange
        const input = '[a][b][c] k=1\n';

        // Act
        const tokens = tokenizeConfig(input);
        const sections = parseIniSections(input);

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          headerToken('b', undefined, 0),
          headerToken('c', undefined, 0),
          {
            kind: 'entry',
            key: 'k',
            value: '1',
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 10,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: undefined, entries: [] },
          { section: 'c', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a]\\n[b][c]\\nk=1` (header, then a chain on its own line, then a body entry), When parseIniSections', () => {
      it('Then the body entry records under the last chained section', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n[b][c]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: undefined, entries: [] },
          { section: 'c', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a][b "s"] k=1` (plain header chained to a subsectioned header), When tokenizeConfig', () => {
      it('Then the entry records under the subsectioned last section b.s.k = 1', () => {
        // Arrange
        const input = '[a][b "s"] k=1\n';

        // Act
        const tokens = tokenizeConfig(input);
        const sections = parseIniSections(input);

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          headerToken('b', 's', 0),
          {
            kind: 'entry',
            key: 'k',
            value: '1',
            startLine: 0,
            endLine: 1,
            sharesHeaderLine: true,
            startCol: 11,
          },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: 's', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a "s"][b] k=1` (subsectioned header chained to a plain header), When parseIniSections', () => {
      it('Then the entry records under the plain last section b.k = 1', () => {
        // Arrange & Act
        const result = parseIniSections('[a "s"][b] k=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: 's', entries: [] },
          { section: 'b', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a][b]` (chain with no entry), When tokenizeConfig', () => {
      it('Then both headers are emitted as empty sections with no entry', () => {
        // Arrange
        const input = '[a][b]\n';

        // Act
        const tokens = tokenizeConfig(input);
        const sections = parseIniSections(input);

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          headerToken('b', undefined, 0),
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
          { section: 'b', subsection: undefined, entries: [] },
        ]);
      });
    });

    describe('Given `[a][b] # c` (chain then a same-line comment), When tokenizeConfig', () => {
      it('Then both headers are emitted, the last carrying the comment flag, with no entry', () => {
        // Arrange & Act
        const result = tokenizeConfig('[a][b] # c\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<ConfigToken>>([
          { kind: 'header', section: 'a', subsection: undefined, line: 0, hasComment: false },
          { kind: 'header', section: 'b', subsection: undefined, line: 0, hasComment: true },
        ]);
      });
    });

    describe('Given `[a][b` (a valid header chained to an unclosed second span), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a][b\n', 1);
      });
    });

    describe('Given `[a][]` (a valid header chained to an empty second span), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a][]\n', 1);
      });
    });

    describe('Given `[a][ b]` (a valid header chained to an interior-whitespace second span), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a][ b]\n', 1);
      });
    });
  });

  describe('the unified key grammar refuses what git refuses', () => {
    describe('Given `[a] bad!key = v` (exclamation in same-line key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a] bad!key = v\n', 1);
      });
    });

    describe('Given `[a] foo bar = v` (space inside same-line key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a] foo bar = v\n', 1);
      });
    });

    describe('Given `[a] foo.dot = v` (dot in same-line key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a] foo.dot = v\n', 1);
      });
    });

    describe('Given `\\tbad!key = v` under a header (exclamation), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tbad!key = v\n', 2);
      });
    });

    describe('Given `\\tunder_score = v` under a header (underscore), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tunder_score = v\n', 2);
      });
    });

    describe('Given `\\t9key = v` under a header (digit-first), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\t9key = v\n', 2);
      });
    });

    describe('Given `\\t-key = v` under a header (dash-first), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\t-key = v\n', 2);
      });
    });

    describe('Given `\\tkey.dot = v` under a header (dot in key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tkey.dot = v\n', 2);
      });
    });

    describe('Given `\\tkey@at = v` under a header (at in key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tkey@at = v\n', 2);
      });
    });

    describe('Given `\\tkey x = v` under a header (space then non-`=`), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tkey x = v\n', 2);
      });
    });
  });

  describe('the unquoted section-name grammar accepts what git accepts', () => {
    describe('Given `[1a]` (digit-first section, unlike keys), When parseIniSections', () => {
      it('Then the section records as 1a', () => {
        // Arrange & Act
        const result = parseIniSections('[1a]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: '1a', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a.b]` (dot in section), When parseIniSections', () => {
      it('Then the text after the first dot becomes the subsection', () => {
        // Arrange & Act
        const result = parseIniSections('[a.b]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: 'b', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a.B]` (mixed-case dotted subsection), When parseIniSections', () => {
      it('Then the subsection is lower-cased', () => {
        // Arrange & Act
        const result = parseIniSections('[a.B]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: 'b', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a.b.c]` (two dots in section), When parseIniSections', () => {
      it('Then only the first dot splits and the rest is one subsection', () => {
        // Arrange & Act
        const result = parseIniSections('[a.b.c]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: 'b.c', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a.]` (trailing dot in section), When parseIniSections', () => {
      it('Then the subsection is empty rather than absent', () => {
        // Arrange & Act
        const result = parseIniSections('[a.]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: '', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[.a]` (leading dot in section), When parseIniSections', () => {
      it('Then the section is empty and the remainder is the subsection', () => {
        // Arrange & Act
        const result = parseIniSections('[.a]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: '', subsection: 'a', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a.b "C"]` (dotted section with a quoted subsection), When parseIniSections', () => {
      it('Then the lowered dotted half joins the verbatim quoted half', () => {
        // Arrange & Act
        const result = parseIniSections('[a.B "C"]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: 'b.C', entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a.]` and `[a ""]` in one file, When parseIniSections', () => {
      it('Then both headers carry the same empty subsection', () => {
        // Arrange & Act
        const result = parseIniSections('[a.]\nk=one\n[a ""]\nk=two\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: '', entries: [{ key: 'k', value: 'one' }] },
          { section: 'a', subsection: '', entries: [{ key: 'k', value: 'two' }] },
        ]);
      });
    });

    describe('Given `[a-b]` (dash in section), When parseIniSections', () => {
      it('Then the section records as a-b', () => {
        // Arrange & Act
        const result = parseIniSections('[a-b]\nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a-b', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });

    describe('Given `[a] ` (trailing space after the bracket), When parseIniSections', () => {
      it('Then the section records as a with the trailing gap ignored', () => {
        // Arrange + Act — a gap after `]` is fine; only whitespace INSIDE the brackets refuses
        const result = parseIniSections('[a] \nk=1\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: '1' }] },
        ]);
      });
    });
  });

  describe('the unquoted section-name grammar refuses what git refuses', () => {
    describe('Given `[a ]` (whitespace before the close), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a ]\nk=1\n', 1);
      });
    });

    describe('Given `[ a]` (whitespace after the open), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[ a]\nk=1\n', 1);
      });
    });

    describe('Given `[a b]` (interior whitespace), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a b]\nk=1\n', 1);
      });
    });

    describe('Given `[ core ]` (padded section name), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[ core ]\nk=1\n', 1);
      });
    });

    describe('Given `[a_b]` (underscore in section, outside the grammar), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a_b]\nk=1\n', 1);
      });
    });
  });

  describe('the unified key grammar accepts what git accepts', () => {
    describe('Given `\\tk = v` under a header, When parseIniSections', () => {
      it('Then a.k = v is recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tk = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });

    describe('Given `\\tk   = v` under a header (spaces before `=`), When parseIniSections', () => {
      it('Then a.k = v is recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tk   = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });

    describe('Given `\\tk\\t= v` under a header (TAB before `=`), When parseIniSections', () => {
      it('Then a.k = v is recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tk\t= v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });

    describe('Given `\\tkey   ` under a header (trailing spaces, no `=`), When parseIniSections', () => {
      it('Then a.key valueless is recorded', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tkey   \n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'key', value: null }] },
        ]);
      });
    });
  });

  describe('orphan (sectionless) keys', () => {
    describe('Given `orphan = v` before any header, When parseIniSections', () => {
      it('Then it records under the empty section with no subsection', () => {
        // Arrange & Act
        const result = parseIniSections('orphan = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: '', subsection: undefined, entries: [{ key: 'orphan', value: 'v' }] },
        ]);
      });
    });

    describe('Given `orphan` (valueless) before any header, When parseIniSections', () => {
      it('Then it records valueless under the empty section', () => {
        // Arrange & Act
        const result = parseIniSections('orphan\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: '', subsection: undefined, entries: [{ key: 'orphan', value: null }] },
        ]);
      });
    });

    describe('Given `orphan = v\\n[a]\\n\\tk = w` (orphan then a section), When parseIniSections', () => {
      it('Then the orphan section precedes the named section', () => {
        // Arrange & Act
        const result = parseIniSections('orphan = v\n[a]\n\tk = w\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: '', subsection: undefined, entries: [{ key: 'orphan', value: 'v' }] },
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'w' }] },
        ]);
      });
    });

    describe('Given a header-only file, When parseIniSections', () => {
      it('Then no empty orphan section is emitted', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tk = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });

    describe('Given `bad!orphan = v` before any header, When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('bad!orphan = v\n', 1);
      });
    });

    describe('Given `9orphan = v` before any header, When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 1', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('9orphan = v\n', 1);
      });
    });

    describe('Given the three empty-section identities, When qualifyKey', () => {
      it('Then an orphan (undefined subsection) renders the bare key with no dot', () => {
        // Arrange & Act
        const result = qualifyKey({ section: '', subsection: undefined, entries: [] }, 'Key');

        // Assert
        expect(result).toBe('key');
      });

      it('Then an empty section with an empty subsection renders both dots before the key', () => {
        // Arrange & Act
        const result = qualifyKey({ section: '', subsection: '', entries: [] }, 'Key');

        // Assert
        expect(result).toBe('..key');
      });

      it('Then a named empty-section subsection renders .subsection.key', () => {
        // Arrange & Act
        const result = qualifyKey({ section: '', subsection: 'x', entries: [] }, 'Key');

        // Assert
        expect(result).toBe('.x.key');
      });
    });

    describe('Given the orphan key `orphan`, When parseConfigKey', () => {
      it('Then it is unaddressable — CONFIG_KEY_INVALID with reason missing-name', () => {
        // Arrange + Act + Assert
        try {
          parseConfigKey('orphan');
          expect.unreachable('orphan key must be unaddressable');
        } catch (err) {
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('CONFIG_KEY_INVALID');
          if (err.data.code === 'CONFIG_KEY_INVALID') {
            expect(err.data.reason).toBe('missing-name');
          }
        }
      });
    });
  });

  describe('mid-key and comment preservation forms', () => {
    describe('Given `\\tab#cd = x` under a header (hash inside the key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tab#cd = x\n', 2);
      });
    });

    describe('Given `\\tab;cd = x` under a header (semicolon inside the key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tab;cd = x\n', 2);
      });
    });

    describe('Given `\\tab # cd = x` under a header (space-hash inside the key), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tab # cd = x\n', 2);
      });
    });

    describe('Given `\\tkey#=v` under a header (hash before the `=`), When parseIniSections', () => {
      it('Then CONFIG_PARSE_ERROR carries line 2', () => {
        // Arrange + Act + Assert
        assertParseConfigRefuses('[a]\n\tkey#=v\n', 2);
      });
    });

    describe('Given `\\t#whole = line` under a header (whole-line comment), When tokenizeConfig', () => {
      it('Then it is a comment token and no entry records', () => {
        // Arrange & Act
        const tokens = tokenizeConfig('[a]\n\t#whole = line\n');
        const sections = parseIniSections('[a]\n\t#whole = line\n');

        // Assert
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([
          headerToken('a', undefined, 0),
          { kind: 'comment', line: 1 },
        ]);
        expect(sections).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [] },
        ]);
      });
    });

    describe('Given a `;`-led whole-line comment that also holds a later `#`, When tokenizeConfig', () => {
      it('Then the earliest marker (the `;`) starts the comment so the line is one comment token', () => {
        // Arrange + Act — `;` sits at column 0, before the `#`; the earliest marker must win.
        const tokens = tokenizeConfig('; a # b\n');

        // Assert — cutting at the later `#` instead would leave `; a`, which the key grammar refuses.
        expect(tokens).toEqual<ReadonlyArray<ConfigToken>>([{ kind: 'comment', line: 0 }]);
      });
    });

    describe('Given `\\tk = v # trailing` under a header (value-side comment), When parseIniSections', () => {
      it('Then a.k = v is recorded with the comment dropped', () => {
        // Arrange & Act
        const result = parseIniSections('[a]\n\tk = v # trailing\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });
  });

  describe('key-scanner guard isolation', () => {
    describe('Given a first character that is not a letter, When parseIniSections', () => {
      it('Then the digit-first key alone refuses on its physical line', () => {
        // Arrange + Act + Assert — isolates the first-char-alpha guard
        assertParseConfigRefuses('[a]\n\t1 = v\n', 2);
      });
    });

    describe('Given a key followed by spaces then `=` (`k   =`), When parseIniSections', () => {
      it('Then the space run is skipped and a.k = v is recorded', () => {
        // Arrange + Act — isolates the post-key space skip on the `=` branch
        const result = parseIniSections('[a]\n\tk   = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });

    describe('Given a key followed by a TAB then `=` (`k\\t=`), When parseIniSections', () => {
      it('Then the TAB is skipped and a.k = v is recorded', () => {
        // Arrange + Act — isolates the post-key TAB skip on the `=` branch
        const result = parseIniSections('[a]\n\tk\t= v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });
    });

    describe('Given the post-key terminator branches, When parseIniSections', () => {
      it('Then a bare EOL records a valueless entry', () => {
        // Arrange + Act — isolates the EOL branch
        const result = parseIniSections('[a]\n\tk\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: null }] },
        ]);
      });

      it('Then a CR-at-EOL records a valueless entry', () => {
        // Arrange + Act — isolates the CR-at-EOL branch
        const result = parseIniSections('[a]\n\tk\r\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: null }] },
        ]);
      });

      it('Then an `=` records a valued entry', () => {
        // Arrange + Act — isolates the `=` branch
        const result = parseIniSections('[a]\n\tk = v\n');

        // Assert
        expect(result).toEqual<ReadonlyArray<IniSection>>([
          { section: 'a', subsection: undefined, entries: [{ key: 'k', value: 'v' }] },
        ]);
      });

      it('Then any other char after the key refuses', () => {
        // Arrange + Act + Assert — isolates the catch-all parse-error branch
        assertParseConfigRefuses('[a]\n\tk: v\n', 2);
      });
    });
  });

  describe('parseGitInt', () => {
    describe('Given a 0x-prefixed hex value', () => {
      describe('When parseGitInt', () => {
        it('Then it parses base-16 to the exact magnitude (0xFF is 255)', () => {
          // Arrange & Act
          const result = parseGitInt('0xFF');

          // Assert
          expect(result).toStrictEqual({ ok: true, value: 255 });
        });
      });
    });

    describe('Given a leading-zero octal value', () => {
      describe('When parseGitInt', () => {
        it('Then it parses base-8 to the exact magnitude (017 is 15)', () => {
          // Arrange & Act
          const result = parseGitInt('017');

          // Assert
          expect(result).toStrictEqual({ ok: true, value: 15 });
        });
      });
    });

    describe('Given a decimal value with a k unit suffix', () => {
      describe('When parseGitInt', () => {
        it('Then it multiplies the magnitude by 1024 (10k is 10240)', () => {
          // Arrange & Act
          const result = parseGitInt('10k');

          // Assert
          expect(result).toStrictEqual({ ok: true, value: 10240 });
        });
      });
    });

    describe('Given a value with leading ASCII whitespace', () => {
      describe('When parseGitInt', () => {
        it('Then the leading spaces and tabs are trimmed before parsing (5 is 5)', () => {
          // Arrange & Act
          const result = parseGitInt(' \t5');

          // Assert
          expect(result).toStrictEqual({ ok: true, value: 5 });
        });
      });
    });

    describe('Given a value with trailing non-unit garbage', () => {
      describe('When parseGitInt', () => {
        it('Then it fails with reason invalid unit (5x is rejected, not 5)', () => {
          // Arrange & Act
          const result = parseGitInt('5x');

          // Assert
          expect(result).toStrictEqual({ ok: false, reason: 'invalid unit' });
        });
      });
    });

    describe('Given a magnitude one past the int64 maximum', () => {
      describe('When parseGitInt', () => {
        it('Then it fails with reason out of range', () => {
          // Arrange & Act
          const result = parseGitInt('9223372036854775808');

          // Assert
          expect(result).toStrictEqual({ ok: false, reason: 'out of range' });
        });
      });
    });
  });

  describe('parseGitBoolean grammar', () => {
    describe('Given a case-insensitive true word', () => {
      describe('When parseGitBoolean', () => {
        it.each([
          { value: 'true', label: 'true' },
          { value: 'TRUE', label: 'TRUE' },
          { value: 'TrUe', label: 'TrUe' },
          { value: 'yes', label: 'yes' },
          { value: 'Yes', label: 'Yes' },
          { value: 'yEs', label: 'yEs' },
          { value: 'on', label: 'on' },
          { value: 'ON', label: 'ON' },
        ])('Then parseGitBoolean($label) is { ok: true, value: true }', ({ value }) => {
          // Arrange & Act
          const result = parseGitBoolean(value);

          // Assert
          expect(result).toStrictEqual({ ok: true, value: true });
        });
      });
    });

    describe('Given a case-insensitive false word', () => {
      describe('When parseGitBoolean', () => {
        it.each([
          { value: 'false', label: 'false' },
          { value: 'FALSE', label: 'FALSE' },
          { value: 'no', label: 'no' },
          { value: 'No', label: 'No' },
          { value: 'off', label: 'off' },
          { value: 'OFF', label: 'OFF' },
          { value: 'oFf', label: 'oFf' },
        ])('Then parseGitBoolean($label) is { ok: true, value: false }', ({ value }) => {
          // Arrange & Act
          const result = parseGitBoolean(value);

          // Assert
          expect(result).toStrictEqual({ ok: true, value: false });
        });
      });
    });

    describe('Given a valueless key (null, git internal NULL)', () => {
      describe('When parseGitBoolean', () => {
        it('Then it is { ok: true, value: true }', () => {
          // Arrange & Act
          const result = parseGitBoolean(null);

          // Assert
          expect(result).toStrictEqual({ ok: true, value: true });
        });
      });
    });

    describe('Given an empty value', () => {
      describe('When parseGitBoolean', () => {
        it('Then it is { ok: true, value: false }', () => {
          // Arrange & Act
          const result = parseGitBoolean('');

          // Assert
          expect(result).toStrictEqual({ ok: true, value: false });
        });
      });
    });

    describe('Given a single quoted space (not empty)', () => {
      describe('When parseGitBoolean', () => {
        it('Then it refuses', () => {
          // Arrange & Act
          const result = parseGitBoolean(' ');

          // Assert
          expect(result).toStrictEqual({ ok: false });
        });
      });
    });

    describe('Given an integer-arm value git accepts as true', () => {
      describe('When parseGitBoolean', () => {
        it.each([
          { value: '1', label: '1' },
          { value: '2', label: '2' },
          { value: '-1', label: '-1' },
          { value: '+1', label: '+1' },
          { value: '007', label: '007 (octal 7)' },
          { value: '0x1', label: '0x1' },
          { value: '0x7fffffff', label: '0x7fffffff (INT_MAX in hex)' },
          { value: '1k', label: '1k' },
          { value: '1K', label: '1K' },
          { value: '1m', label: '1m' },
          { value: '1M', label: '1M' },
          { value: '1g', label: '1g' },
          { value: '1G', label: '1G' },
          { value: '2147483647', label: '2147483647 (INT_MAX, boundary)' },
          { value: '-2147483648', label: '-2147483648 (INT_MIN, boundary)' },
        ])('Then parseGitBoolean($label) is { ok: true, value: true }', ({ value }) => {
          // Arrange & Act
          const result = parseGitBoolean(value);

          // Assert
          expect(result).toStrictEqual({ ok: true, value: true });
        });
      });
    });

    describe('Given an integer-arm value git accepts as false (zero in every radix)', () => {
      describe('When parseGitBoolean', () => {
        it.each([
          { value: '0', label: '0' },
          { value: '00', label: '00' },
          { value: '0x0', label: '0x0' },
          { value: '0k', label: '0k' },
        ])('Then parseGitBoolean($label) is { ok: true, value: false }', ({ value }) => {
          // Arrange & Act
          const result = parseGitBoolean(value);

          // Assert
          expect(result).toStrictEqual({ ok: true, value: false });
        });
      });
    });

    describe('Given an integer-arm value that overflows the C int range', () => {
      describe('When parseGitBoolean', () => {
        it.each([
          { value: '2147483648', label: '2147483648 (one past INT_MAX)' },
          { value: '-2147483649', label: '-2147483649 (one past INT_MIN)' },
          { value: '0x80000000', label: '0x80000000 (same overflow, hex)' },
          { value: '2g', label: '2g (same overflow, scaled)' },
        ])('Then parseGitBoolean($label) refuses', ({ value }) => {
          // Arrange & Act
          const result = parseGitBoolean(value);

          // Assert
          expect(result).toStrictEqual({ ok: false });
        });
      });
    });

    describe('Given a value that is neither a word nor an integer', () => {
      describe('When parseGitBoolean', () => {
        it.each([
          { value: 'maybe', label: 'maybe' },
          { value: 'truthy', label: 'truthy' },
          { value: '1.0', label: '1.0' },
        ])('Then parseGitBoolean($label) refuses', ({ value }) => {
          // Arrange & Act
          const result = parseGitBoolean(value);

          // Assert
          expect(result).toStrictEqual({ ok: false });
        });
      });
    });
  });

  describe('findFirstInvalidCompression', () => {
    describe('Given a config with no invalid compression value', () => {
      describe('When findFirstInvalidCompression', () => {
        it.each([
          { config: '[user]\n\tname = Bob\n', label: 'no [core] section' },
          { config: '[core]\n\tbare = false\n', label: 'core.loosecompression is absent' },
          {
            config: '[core]\n\tloosecompression = 5\n',
            label: 'core.loosecompression = 5 (valid)',
          },
          {
            config: '[core]\n\tcompression = 9\n',
            label: 'core.compression = 9 (zlib maximum, valid)',
          },
        ])('Then returns undefined ($label)', async ({ config }) => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);

          // Act
          const result = await findFirstInvalidCompression(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a loosecompression or compression value with an invalid unit, When findFirstInvalidCompression', () => {
      it.each([
        {
          config: '[core]\n\tloosecompression\n',
          key: 'core.loosecompression',
          value: '',
          label: 'loosecompression is valueless (null value)',
        },
        {
          config: '[core]\n\tloosecompression = abc\n',
          key: 'core.loosecompression',
          value: 'abc',
          label: 'loosecompression = abc',
        },
        {
          config: '[core]\n\tcompression = abc\n',
          key: 'core.compression',
          value: 'abc',
          label: 'compression = abc',
        },
      ])(
        'Then returns numeric failure with reason invalid unit ($label)',
        async ({ config, key, value }) => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);

          // Act
          const result = await findFirstInvalidCompression(ctx);

          // Assert
          expect(result).not.toBeUndefined();
          expect(result?.key).toBe(key);
          expect(result?.failure.kind).toBe('numeric');
          if (result?.failure.kind === 'numeric') {
            expect(result.failure.value).toBe(value);
            expect(result.failure.reason).toBe('invalid unit');
          }
        },
      );
    });

    describe('Given core.loosecompression = 999999999999999999999999 (out of range)', () => {
      describe('When findFirstInvalidCompression', () => {
        it('Then returns numeric failure with reason out of range', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            '[core]\n\tloosecompression = 999999999999999999999999\n',
          );

          // Act
          const result = await findFirstInvalidCompression(ctx);

          // Assert
          expect(result).not.toBeUndefined();
          expect(result?.failure.kind).toBe('numeric');
          if (result?.failure.kind === 'numeric') {
            expect(result.failure.reason).toBe('out of range');
          }
        });
      });
    });

    describe('Given a loosecompression or compression value outside the zlib range, When findFirstInvalidCompression', () => {
      it.each([
        {
          config: '[core]\n\tloosecompression = 99\n',
          level: 99,
          label: 'loosecompression = 99 (valid int, outside zlib range)',
        },
        {
          config: '[core]\n\tloosecompression = -2\n',
          level: -2,
          label: 'loosecompression = -2 (valid int, below zlib min)',
        },
        {
          config: '[core]\n\tcompression = 10\n',
          level: 10,
          label: 'compression = 10 (one past the zlib maximum)',
        },
      ])('Then returns zlib failure with the level ($label)', async ({ config, level }) => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);

        // Act
        const result = await findFirstInvalidCompression(ctx);

        // Assert
        expect(result).not.toBeUndefined();
        expect(result?.failure.kind).toBe('zlib');
        if (result?.failure.kind === 'zlib') {
          expect(result.failure.level).toBe(level);
        }
      });
    });

    describe('Given loosecompression = abc (line 2) before compression = abc (line 3)', () => {
      describe('When findFirstInvalidCompression', () => {
        it('Then returns the loosecompression entry (first failing by line)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            '[core]\n\tloosecompression = abc\n\tcompression = abc\n',
          );

          // Act
          const result = await findFirstInvalidCompression(ctx);

          // Assert
          expect(result?.key).toBe('core.loosecompression');
        });
      });
    });

    describe('Given compression = abc (line 2) before loosecompression = abc (line 3)', () => {
      describe('When findFirstInvalidCompression', () => {
        it('Then returns the compression entry (first failing by line)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            '[core]\n\tcompression = abc\n\tloosecompression = abc\n',
          );

          // Act
          const result = await findFirstInvalidCompression(ctx);

          // Assert
          expect(result?.key).toBe('core.compression');
        });
      });
    });
  });

  describe('findLastInvalidMaxTreeDepth', () => {
    describe('Given core.maxTreeDepth = 2.5 (line 2) then core.maxTreeDepth = 2048 (line 3)', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it('Then returns undefined (the last, valid entry is the effective one)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            '[core]\n\tmaxTreeDepth = 2.5\n\tmaxTreeDepth = 2048\n',
          );

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given core.maxTreeDepth = 2048 (line 2) then core.maxTreeDepth = 2.5 (line 3)', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it('Then returns the entry for 2.5 (only the last entry is validated)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            '[core]\n\tmaxTreeDepth = 2048\n\tmaxTreeDepth = 2.5\n',
          );

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result).not.toBeUndefined();
          expect(result?.key).toBe('core.maxtreedepth');
          expect(result?.value).toBe('2.5');
          expect(result?.reason).toBe('invalid unit');
        });
      });
    });

    describe('Given a valueless core.maxTreeDepth entry (no "=")', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it("Then returns an entry with value '' and reason invalid unit", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tmaxTreeDepth\n');

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result?.value).toBe('');
          expect(result?.reason).toBe('invalid unit');
        });
      });
    });

    describe('Given an empty core.maxTreeDepth value ("maxTreeDepth =")', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it("Then returns an entry with value '' and reason invalid unit", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tmaxTreeDepth =\n');

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result?.value).toBe('');
          expect(result?.reason).toBe('invalid unit');
        });
      });
    });

    describe('Given a mixed-case core.MaxTreeDepth key with an invalid value', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it('Then reports the qualified key all-lowercase', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tMaxTreeDepth = 2.5\n');

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result?.key).toBe('core.maxtreedepth');
        });
      });
    });

    describe('Given core.maxTreeDepth under an unrelated section', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it('Then it reports nothing', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[foo]\n\tmaxTreeDepth = 2.5\n');

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given core.maxTreeDepth under a [core "sub"] subsection', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it('Then it reports nothing', async () => {
          // Arrange — the key is `core.maxTreeDepth` only when [core] carries
          // no subsection; a subsectioned block is a different key entirely.
          const ctx = createMemoryContext();
          await seed(ctx, '[core "sub"]\n\tmaxTreeDepth = 2.5\n');

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given the same key split across [core] and [CORE]', () => {
      describe('When the value is applied and validated', () => {
        it('Then both observe the last-wins value, as git does', async () => {
          // Arrange — git matches section names case-insensitively, so [CORE]
          // is the same section and its entry wins. The applier and the
          // validator must agree on which entry is effective; a case-sensitive
          // applier would apply 4096 while the gate cleared 2048.
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tmaxTreeDepth = 4096\n[CORE]\n\tmaxTreeDepth = 2048\n');

          // Act
          const parsed = await readConfig(ctx);
          const invalid = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(parsed.core?.maxTreeDepth).toBe(2048);
          expect(invalid).toBeUndefined();
        });
      });
    });

    describe('Given an invalid core.maxTreeDepth in an upper-case [CORE] block', () => {
      describe('When findLastInvalidMaxTreeDepth', () => {
        it('Then it reports the entry, because [CORE] is [core]', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[CORE]\n\tmaxTreeDepth = 2.5\n');

          // Act
          const result = await findLastInvalidMaxTreeDepth(ctx);

          // Assert
          expect(result?.key).toBe('core.maxtreedepth');
          expect(result?.value).toBe('2.5');
        });
      });
    });
  });

  describe('findLastInvalidDeltaBaseCacheLimit', () => {
    describe('Given core.deltaBaseCacheLimit = -1 (negative)', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it("Then returns an entry with reason 'invalid unit'", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tdeltaBaseCacheLimit = -1\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result?.key).toBe('core.deltabasecachelimit');
          expect(result?.value).toBe('-1');
          expect(result?.reason).toBe('invalid unit');
        });
      });
    });

    describe('Given core.deltaBaseCacheLimit past the uint64 ceiling', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it("Then returns an entry with reason 'out of range'", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tdeltaBaseCacheLimit = 18446744073709551616\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result?.key).toBe('core.deltabasecachelimit');
          expect(result?.value).toBe('18446744073709551616');
          expect(result?.reason).toBe('out of range');
        });
      });
    });

    describe('Given a valueless core.deltaBaseCacheLimit entry (no "=")', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it("Then returns an entry with value '' and reason invalid unit", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tdeltaBaseCacheLimit\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result?.value).toBe('');
          expect(result?.reason).toBe('invalid unit');
        });
      });
    });

    describe('Given a valid core.deltaBaseCacheLimit (e.g. 4m)', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it('Then returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tdeltaBaseCacheLimit = 4m\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given deltaBaseCacheLimit = -1 (line 2) then deltaBaseCacheLimit = 4m (line 3) — invalid-then-valid', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it('Then returns undefined (the last, valid entry is the effective one)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tdeltaBaseCacheLimit = -1\n\tdeltaBaseCacheLimit = 4m\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given deltaBaseCacheLimit = 4m (line 2) then deltaBaseCacheLimit = -1 (line 3) — valid-then-invalid', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it('Then returns the entry for -1 (only the last entry is validated)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tdeltaBaseCacheLimit = 4m\n\tdeltaBaseCacheLimit = -1\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result?.key).toBe('core.deltabasecachelimit');
          expect(result?.value).toBe('-1');
          expect(result?.reason).toBe('invalid unit');
        });
      });
    });

    describe('Given an invalid deltaBaseCacheLimit ahead of the first header', () => {
      describe('When findLastInvalidDeltaBaseCacheLimit', () => {
        it('Then returns undefined — a key with no section is not a [core] key', async () => {
          // Arrange — measured against git 2.55.0: a key ahead of every header
          // is refused with "key does not contain a section", so it is never
          // the effective `core.deltaBaseCacheLimit`.
          const ctx = createMemoryContext();
          await seed(ctx, 'deltaBaseCacheLimit = -1\n[core]\n\tbare = true\n');

          // Act
          const result = await findLastInvalidDeltaBaseCacheLimit(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('findLastInvalidPackedGitBound', () => {
    describe.each(['packedGitWindowSize', 'packedGitLimit'] as const)(
      'Given a malformed core.%s',
      (key) => {
        describe('When findLastInvalidPackedGitBound', () => {
          it.each([
            { config: `[core]\n\t${key} = abc\n`, value: 'abc', reason: 'invalid unit' as const },
            { config: `[core]\n\t${key} = -1\n`, value: '-1', reason: 'invalid unit' as const },
            { config: `[core]\n\t${key} = \n`, value: '', reason: 'invalid unit' as const },
            {
              config: `[core]\n\t${key} = 18446744073709551616\n`,
              value: '18446744073709551616',
              reason: 'out of range' as const,
            },
          ])(
            'Then it returns key/value/reason for $reason ($value)',
            async ({ config, value, reason }) => {
              // Arrange
              const ctx = createMemoryContext();
              await seed(ctx, config);

              // Act
              const result = await findLastInvalidPackedGitBound(ctx);

              // Assert
              expect(result?.key).toBe(`core.${key.toLowerCase()}`);
              expect(result?.value).toBe(value);
              expect(result?.reason).toBe(reason);
            },
          );
        });

        describe('When findLastInvalidPackedGitBound runs against a valueless entry (no "=")', () => {
          it("Then returns value '', reason invalid unit, and the 1-based line", async () => {
            // Arrange
            const ctx = createMemoryContext();
            await seed(ctx, `[core]\n\t${key}\n`);

            // Act
            const result = await findLastInvalidPackedGitBound(ctx);

            // Assert
            expect(result?.value).toBe('');
            expect(result?.reason).toBe('invalid unit');
            expect(result?.line).toBe(2);
          });
        });

        describe('When findLastInvalidPackedGitBound runs against a valid value (e.g. 4m)', () => {
          it('Then returns undefined', async () => {
            // Arrange
            const ctx = createMemoryContext();
            await seed(ctx, `[core]\n\t${key} = 4m\n`);

            // Act
            const result = await findLastInvalidPackedGitBound(ctx);

            // Assert
            expect(result).toBeUndefined();
          });
        });
      },
    );

    describe('Given packedGitLimit malformed on line 2 and packedGitWindowSize malformed on line 3', () => {
      describe('When findLastInvalidPackedGitBound', () => {
        it('Then returns packedGitWindowSize — git reads it before packedGitLimit, whatever the file order', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tpackedGitLimit = -1\n\tpackedGitWindowSize = -1\n');

          // Act
          const result = await findLastInvalidPackedGitBound(ctx);

          // Assert
          expect(result?.key).toBe('core.packedgitwindowsize');
          expect(result?.line).toBe(3);
        });
      });
    });

    describe('Given packedGitWindowSize malformed on line 2 and packedGitLimit malformed on line 3', () => {
      describe('When findLastInvalidPackedGitBound', () => {
        it('Then returns the earlier (packedGitWindowSize) entry — first in file order', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tpackedGitWindowSize = -1\n\tpackedGitLimit = -1\n');

          // Act
          const result = await findLastInvalidPackedGitBound(ctx);

          // Assert
          expect(result?.key).toBe('core.packedgitwindowsize');
          expect(result?.line).toBe(2);
        });
      });
    });

    describe.each(['packedGitWindowSize', 'packedGitLimit'] as const)(
      'Given core.%s malformed and then valid',
      (key) => {
        describe('When findLastInvalidPackedGitBound', () => {
          it('Then returns undefined — git reads only the last entry', async () => {
            // Arrange
            const ctx = createMemoryContext();
            await seed(ctx, `[core]\n\t${key} = x\n\t${key} = 1\n`);
            const sut = findLastInvalidPackedGitBound;

            // Act
            const result = await sut(ctx);

            // Assert
            expect(result).toBeUndefined();
          });
        });
      },
    );

    describe.each(['packedGitWindowSize', 'packedGitLimit'] as const)(
      'Given core.%s valid and then malformed',
      (key) => {
        describe('When findLastInvalidPackedGitBound', () => {
          it('Then returns the last entry on its own line', async () => {
            // Arrange
            const ctx = createMemoryContext();
            await seed(ctx, `[core]\n\t${key} = 1\n\t${key} = x\n`);
            const sut = findLastInvalidPackedGitBound;

            // Act
            const result = await sut(ctx);

            // Assert
            expect(result).toEqual({
              key: `core.${key.toLowerCase()}`,
              source: `${ctx.layout.gitDir}/config`,
              value: 'x',
              reason: 'invalid unit',
              line: 3,
            });
          });
        });
      },
    );

    describe('Given a valid packedGitWindowSize and packedGitLimit malformed and then valid around it', () => {
      describe('When findLastInvalidPackedGitBound', () => {
        it('Then returns undefined — each key is read on its own last entry', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(
            ctx,
            '[core]\n\tpackedGitLimit = x\n\tpackedGitWindowSize = 1\n\tpackedGitLimit = 1\n',
          );
          const sut = findLastInvalidPackedGitBound;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed packedGitWindowSize entry outside [core]', () => {
      describe('When findLastInvalidPackedGitBound', () => {
        it('Then returns undefined — a [pack] key is not a [core] key', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[pack]\n\tpackedGitWindowSize = -1\n');

          // Act
          const result = await findLastInvalidPackedGitBound(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed packedGitWindowSize value that appears before any section header', () => {
      describe('When findLastInvalidPackedGitBound', () => {
        it('Then returns undefined — inSection starts false and only a matching [core] header sets it', async () => {
          // Arrange — a pre-header bare key must NOT match. Mutant
          // (inSection=true) would wrongly check and return it.
          const ctx = createMemoryContext();
          await seed(ctx, '\tpackedGitWindowSize = -1\n[core]\n\tbare = true\n');

          // Act
          const result = await findLastInvalidPackedGitBound(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('findFirstInvalidBoolean', () => {
    describe('Given two malformed boolean keys under [core]', () => {
      describe('When findFirstInvalidBoolean', () => {
        it('Then it returns the lower-line entry', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tsparseCheckout = maybe\n\tsparseCheckoutCone = also-bad\n');

          // Act
          const result = await findFirstInvalidBoolean(ctx, 'core', undefined, [
            'sparsecheckout',
            'sparsecheckoutcone',
          ]);

          // Assert
          expect(result?.key).toBe('core.sparsecheckout');
          expect(result?.value).toBe('maybe');
          expect(result?.line).toBe(2);
        });
      });
    });

    describe('Given a malformed key under [core] but the caller asks about [commit]', () => {
      describe('When findFirstInvalidBoolean', () => {
        it('Then it returns undefined (out of section)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tsparseCheckout = maybe\n');

          // Act
          const result = await findFirstInvalidBoolean(ctx, 'commit', undefined, ['gpgsign']);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a valid boolean value', () => {
      describe('When findFirstInvalidBoolean', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tsparseCheckout = true\n');

          // Act
          const result = await findFirstInvalidBoolean(ctx, 'core', undefined, ['sparsecheckout']);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given the requested key is absent', () => {
      describe('When findFirstInvalidBoolean', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tbare = true\n');

          // Act
          const result = await findFirstInvalidBoolean(ctx, 'core', undefined, ['sparsecheckout']);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed key under an explicit subsection', () => {
      describe('When findFirstInvalidBoolean', () => {
        it('Then it returns the qualified key with the subsection verbatim', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[diff "MyDriver"]\n\tcachetextconv = maybe\n');

          // Act
          const result = await findFirstInvalidBoolean(ctx, 'diff', 'MyDriver', ['cachetextconv']);

          // Assert
          expect(result?.key).toBe('diff.MyDriver.cachetextconv');
        });
      });
    });
  });

  describe('readPromisorRemoteNames', () => {
    describe.each([
      { given: 'no remote config', config: '', expected: [] },
      {
        given: 'promisor and partialclonefilter remotes in config order',
        config: '[remote "b"]\n\tpartialclonefilter = blob:none\n[remote "a"]\n\tPROMISOR = yes\n',
        expected: ['b', 'a'],
      },
      {
        given: 'a remote both promisor and filtered, repeated across headers',
        config: '[remote "a"]\n\tpromisor\n[remote "a"]\n\tpartialclonefilter = blob:none\n',
        expected: ['a'],
      },
      {
        given: 'a promisor value false or outside the boolean grammar',
        config: '[remote "a"]\n\tpromisor = false\n[remote "b"]\n\tpromisor = maybe\n',
        expected: [],
      },
      {
        given: 'a promisor then a false',
        config: '[remote "a"]\n\tpromisor = true\n\tpromisor = false\n',
        expected: ['a'],
      },
      {
        given: 'an upper-cased subsectionless section',
        config: '[REMOTE]\n\tpromisor = true\n',
        expected: [''],
      },
      {
        given: 'a promisor key under another section',
        config: '[remote "a"]\n\turl = x\n[core]\n\tpromisor = true\n',
        expected: [],
      },
      { given: 'an unrelated remote key', config: '[remote "a"]\n\turl = x\n', expected: [] },
      {
        given: 'an unrelated remote key holding a true boolean',
        config: '[remote "a"]\n\turl = true\n',
        expected: [],
      },
      {
        given: 'extensions.partialClone naming the first of two promisor remotes',
        config:
          '[remote "a"]\n\tpromisor = true\n[remote "b"]\n\tpromisor = true\n[extensions]\n\tpartialClone = a\n',
        expected: ['b', 'a'],
      },
      {
        given: 'a /-leading remote name',
        config: '[remote "/abs"]\n\tpromisor = true\n[remote "ok"]\n\tpromisor = true\n',
        expected: ['ok'],
      },
      {
        given: 'extensions.partialClone naming a configured remote and a new one',
        config: '[remote "a"]\n\tpromisor = true\n[extensions]\n\tpartialClone = a\n',
        expected: ['a'],
      },
      {
        given: 'extensions.partialClone alone',
        config: '[extensions]\n\tpartialClone = o\n',
        expected: ['o'],
      },
      {
        given: 'a /-leading extensions.partialClone',
        config: '[extensions]\n\tpartialClone = /abs\n',
        expected: [],
      },
    ])('Given $given, When readPromisorRemoteNames', ({ config, expected }) => {
      it('Then it returns the registered promisor remote names', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);
        const sut = readPromisorRemoteNames;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual(expected);
      });
    });

    describe('Given a /-leading remote registered by each of its entries and by extensions.partialClone', () => {
      describe('When readPromisorRemoteNames', () => {
        it('Then it warns once per registering entry, in config order, as git does', async () => {
          // Arrange
          const base = createMemoryContext();
          await seed(
            base,
            '[remote "/x"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n\tpromisor = false\n' +
              '[remote "ok"]\n\tpromisor = true\n[remote "/x"]\n\tpromisor\n[extensions]\n\tpartialClone = /z\n',
          );
          const warn = vi.fn();
          const ctx: Context = { ...base, logger: { warn } };
          const sut = readPromisorRemoteNames;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual(['ok']);
          expect(warn.mock.calls).toEqual(
            ['/x', '/x', '/x', '/z'].map((remote) => [
              "readPromisorRemoteNames: promisor remote name cannot begin with '/'",
              { remote },
            ]),
          );
        });
      });
    });

    describe('Given only registrable promisor remotes', () => {
      describe('When readPromisorRemoteNames', () => {
        it('Then it warns nothing', async () => {
          // Arrange
          const base = createMemoryContext();
          await seed(base, '[remote "a"]\n\tpromisor = true\n[extensions]\n\tpartialClone = b\n');
          const warn = vi.fn();
          const ctx: Context = { ...base, logger: { warn } };
          const sut = readPromisorRemoteNames;

          // Act
          await sut(ctx);

          // Assert
          expect(warn).not.toHaveBeenCalled();
        });
      });
    });
  });

  describe('findFirstInvalidBooleanInSection', () => {
    describe('Given [diff "a"] valid and [diff "MyDriver"] malformed cachetextconv', () => {
      describe('When findFirstInvalidBooleanInSection', () => {
        it('Then it returns the lower-line entry with the subsection kept verbatim', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(
            ctx,
            '[diff "a"]\n\tcachetextconv = true\n[diff "MyDriver"]\n\tcachetextconv = maybe\n',
          );

          // Act
          const result = await findFirstInvalidBooleanInSection(ctx, 'diff', ['cachetextconv']);

          // Assert
          expect(result?.key).toBe('diff.MyDriver.cachetextconv');
          expect(result?.value).toBe('maybe');
          expect(result?.line).toBe(4);
        });
      });
    });

    describe('Given a malformed key under a flat (no-subsection) section', () => {
      describe('When findFirstInvalidBooleanInSection', () => {
        it('Then the qualified key has no subsection segment', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[diff]\n\tcachetextconv = maybe\n');

          // Act
          const result = await findFirstInvalidBooleanInSection(ctx, 'diff', ['cachetextconv']);

          // Assert
          expect(result?.key).toBe('diff.cachetextconv');
        });
      });
    });

    describe('Given a malformed key under a non-matching section', () => {
      describe('When findFirstInvalidBooleanInSection', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[other "x"]\n\tcachetextconv = maybe\n');

          // Act
          const result = await findFirstInvalidBooleanInSection(ctx, 'diff', ['cachetextconv']);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed non-target key under a matching subsection', () => {
      describe('When findFirstInvalidBooleanInSection', () => {
        it('Then it returns undefined', async () => {
          // Arrange — `textconv` is not in the requested key set.
          const ctx = createMemoryContext();
          await seed(ctx, '[diff "a"]\n\ttextconv = maybe\n');

          // Act
          const result = await findFirstInvalidBooleanInSection(ctx, 'diff', ['cachetextconv']);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('findFirstInvalidLogAllRefUpdates', () => {
    describe('Given core.logAllRefUpdates holds a value that fails both the tri-state literal and the boolean grammar', () => {
      describe('When findFirstInvalidLogAllRefUpdates', () => {
        it('Then it returns the entry', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tlogAllRefUpdates = maybe\n');

          // Act
          const result = await findFirstInvalidLogAllRefUpdates(ctx);

          // Assert
          expect(result?.key).toBe('core.logallrefupdates');
          expect(result?.value).toBe('maybe');
          expect(result?.line).toBe(2);
        });
      });
    });

    describe('Given core.logAllRefUpdates holds the tri-state literal "always" (any case)', () => {
      describe('When findFirstInvalidLogAllRefUpdates', () => {
        it.each([
          { value: 'always', label: 'lower-case' },
          { value: 'Always', label: 'mixed-case' },
          { value: 'ALWAYS', label: 'upper-case' },
        ])('Then it returns undefined ($label)', async ({ value }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[core]\n\tlogAllRefUpdates = ${value}\n`);

          // Act
          const result = await findFirstInvalidLogAllRefUpdates(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given core.logAllRefUpdates holds a valid boolean value', () => {
      describe('When findFirstInvalidLogAllRefUpdates', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tlogAllRefUpdates = true\n');

          // Act
          const result = await findFirstInvalidLogAllRefUpdates(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given core.logAllRefUpdates is valueless', () => {
      describe('When findFirstInvalidLogAllRefUpdates', () => {
        it('Then it returns undefined (valueless is boolean-true)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tlogAllRefUpdates\n');

          // Act
          const result = await findFirstInvalidLogAllRefUpdates(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given the key is absent', () => {
      describe('When findFirstInvalidLogAllRefUpdates', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[core]\n\tbare = true\n');

          // Act
          const result = await findFirstInvalidLogAllRefUpdates(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed value sits under a non-[core] section', () => {
      describe('When findFirstInvalidLogAllRefUpdates', () => {
        it('Then it returns undefined (out of section)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[other]\n\tlogAllRefUpdates = maybe\n');

          // Act
          const result = await findFirstInvalidLogAllRefUpdates(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('findFirstInvalidPushGpgSign', () => {
    describe('Given push.gpgSign holds a value that fails both the tri-state literal and the boolean grammar', () => {
      describe('When findFirstInvalidPushGpgSign', () => {
        it('Then it returns the entry', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[push]\n\tgpgSign = maybe\n');

          // Act
          const result = await findFirstInvalidPushGpgSign(ctx);

          // Assert
          expect(result?.key).toBe('push.gpgsign');
          expect(result?.value).toBe('maybe');
          expect(result?.line).toBe(2);
        });
      });
    });

    describe('Given push.gpgSign holds the tri-state literal "if-asked" (any case)', () => {
      describe('When findFirstInvalidPushGpgSign', () => {
        it.each([
          { value: 'if-asked', label: 'lower-case' },
          { value: 'If-Asked', label: 'mixed-case' },
          { value: 'IF-ASKED', label: 'upper-case' },
        ])('Then it returns undefined ($label)', async ({ value }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[push]\n\tgpgSign = ${value}\n`);

          // Act
          const result = await findFirstInvalidPushGpgSign(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given push.gpgSign holds a valid boolean value', () => {
      describe('When findFirstInvalidPushGpgSign', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[push]\n\tgpgSign = true\n');

          // Act
          const result = await findFirstInvalidPushGpgSign(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given push.gpgSign is valueless', () => {
      describe('When findFirstInvalidPushGpgSign', () => {
        it('Then it returns undefined (valueless is boolean-true)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[push]\n\tgpgSign\n');

          // Act
          const result = await findFirstInvalidPushGpgSign(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given the key is absent', () => {
      describe('When findFirstInvalidPushGpgSign', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[push]\n\tdefault = simple\n');

          // Act
          const result = await findFirstInvalidPushGpgSign(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed value sits under a non-[push] section', () => {
      describe('When findFirstInvalidPushGpgSign', () => {
        it('Then it returns undefined (out of section)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[other]\n\tgpgSign = maybe\n');

          // Act
          const result = await findFirstInvalidPushGpgSign(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('findFirstInvalidAutoSetupMerge', () => {
    describe('Given branch.autoSetupMerge holds a value that fails both its literals and the boolean grammar', () => {
      describe('When findFirstInvalidAutoSetupMerge', () => {
        it('Then it returns the entry', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[branch]\n\tautoSetupMerge = maybe\n');

          // Act
          const result = await findFirstInvalidAutoSetupMerge(ctx);

          // Assert
          expect(result?.key).toBe('branch.autosetupmerge');
          expect(result?.value).toBe('maybe');
          expect(result?.line).toBe(2);
        });
      });
    });

    describe('Given branch.autoSetupMerge holds one of its exact literals or a boolean', () => {
      describe('When findFirstInvalidAutoSetupMerge', () => {
        it.each(['always', 'inherit', 'simple', 'false', ''])(
          'Then it returns undefined for "%s"',
          async (value) => {
            // Arrange
            const ctx = createMemoryContext();
            await seed(ctx, `[branch]\n\tautoSetupMerge = ${value}\n`);

            // Act
            const result = await findFirstInvalidAutoSetupMerge(ctx);

            // Assert
            expect(result).toBeUndefined();
          },
        );
      });
    });

    describe('Given a literal spelled in another case', () => {
      describe('When findFirstInvalidAutoSetupMerge', () => {
        it('Then it returns the entry (the literals compare case-sensitively)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[branch]\n\tautoSetupMerge = Always\n');

          // Act
          const result = await findFirstInvalidAutoSetupMerge(ctx);

          // Assert
          expect(result?.value).toBe('Always');
        });
      });
    });

    describe('Given the malformed value sits under a [branch "<name>"] subsection', () => {
      describe('When findFirstInvalidAutoSetupMerge', () => {
        it('Then it returns undefined (a per-branch key is another variable)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[branch "x"]\n\tautoSetupMerge = maybe\n');

          // Act
          const result = await findFirstInvalidAutoSetupMerge(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('Given branch.autoSetupMerge holds a malformed value', () => {
    describe('When assertOperationalRepository runs', () => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE naming the key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedHead(ctx);
        await seed(ctx, '[branch]\n\tautoSetupMerge = maybe\n');

        // Act
        const result = await assertOperationalRepository(ctx).catch((err: unknown) => err);

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect((result as TsgitError).data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'branch.autosetupmerge',
          value: 'maybe',
        });
      });
    });
  });

  describe('Given branch.autoSetupRebase is set', () => {
    describe.each([
      {
        label: 'valueless',
        config: '[branch]\n\tautoSetupRebase\n',
        data: { code: 'CONFIG_MISSING_VALUE', key: 'branch.autosetuprebase', line: 2 },
      },
      {
        label: 'to a word outside its literals',
        config: '[branch]\n\tautoSetupRebase = bogus\n',
        data: {
          code: 'CONFIG_INVALID_ENUM_VALUE',
          key: 'branch.autosetuprebase',
          value: 'bogus',
          line: 2,
        },
      },
      {
        label: 'to a literal in another case',
        config: '[user]\n\tname = a\n[branch]\n\tautoSetupRebase = Always\n',
        data: {
          code: 'CONFIG_INVALID_ENUM_VALUE',
          key: 'branch.autosetuprebase',
          value: 'Always',
          line: 4,
        },
      },
    ])('$label', ({ config, data }) => {
      describe('When assertOperationalRepository runs', () => {
        it('Then it refuses the way git_default_config dies', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seedHead(ctx);
          await seed(ctx, config);

          // Act
          const result = await assertOperationalRepository(ctx).catch((err: unknown) => err);

          // Assert
          expect((result as TsgitError).data).toMatchObject(data);
        });
      });
    });

    describe.each(['never', 'local', 'remote', 'always'])('to its literal %s', (value) => {
      describe('When assertOperationalRepository runs', () => {
        it('Then it passes', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seedHead(ctx);
          await seed(
            ctx,
            `[branch]\n\tautoSetupRebase = ${value}\n[branch "x"]\n\tautoSetupRebase = bogus\n`,
          );

          // Act
          const result = await assertOperationalRepository(ctx).catch((err: unknown) => err);

          // Assert
          expect(result).not.toBeInstanceOf(TsgitError);
        });
      });
    });
  });

  describe('Given core.disambiguate is set', () => {
    describe.each([
      {
        label: 'valueless',
        config: '[core]\n\tdisambiguate\n',
        data: { code: 'CONFIG_MISSING_VALUE', key: 'core.disambiguate', line: 2 },
      },
      {
        label: 'to a word naming no hint type',
        config: '[user]\n\tname = a\n[core]\n\tdisambiguate = bogus\n',
        data: {
          code: 'CONFIG_INVALID_ENUM_VALUE',
          key: 'core.disambiguate',
          value: 'bogus',
          line: 4,
        },
      },
    ])('$label', ({ config, data }) => {
      describe('When assertOperationalRepository runs', () => {
        it('Then it refuses the way git_default_config dies', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seedHead(ctx);
          await seed(ctx, config);

          // Act
          const result = await assertOperationalRepository(ctx).catch((err: unknown) => err);

          // Assert
          expect((result as TsgitError).data).toMatchObject(data);
        });
      });
    });

    describe.each(['none', 'COMMIT', 'committish', 'tree', 'treeish', 'Blob'])(
      'to the hint type %s',
      (value) => {
        describe('When assertOperationalRepository runs', () => {
          it('Then it passes', async () => {
            // Arrange
            const ctx = createMemoryContext();
            await seedHead(ctx);
            await seed(ctx, `[core]\n\tdisambiguate = ${value}\n`);

            // Act
            const result = await assertOperationalRepository(ctx).catch((err: unknown) => err);

            // Assert
            expect(result).not.toBeInstanceOf(TsgitError);
          });
        });
      },
    );
  });

  describe('findFirstInvalidDiffBinary', () => {
    describe('Given diff.MyDriver.binary holds a value that fails both the tri-state literal and the boolean grammar', () => {
      describe('When findFirstInvalidDiffBinary', () => {
        it('Then it returns the entry', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[diff "MyDriver"]\n\tbinary = maybe\n');

          // Act
          const result = await findFirstInvalidDiffBinary(ctx);

          // Assert
          expect(result?.key).toBe('diff.MyDriver.binary');
          expect(result?.value).toBe('maybe');
          expect(result?.line).toBe(2);
        });
      });
    });

    describe('Given diff.MyDriver.binary holds the tri-state literal "auto" (any case)', () => {
      describe('When findFirstInvalidDiffBinary', () => {
        it.each([
          { value: 'auto', label: 'lower-case' },
          { value: 'Auto', label: 'mixed-case' },
          { value: 'AUTO', label: 'upper-case' },
        ])('Then it returns undefined ($label)', async ({ value }) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[diff "MyDriver"]\n\tbinary = ${value}\n`);

          // Act
          const result = await findFirstInvalidDiffBinary(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given diff.MyDriver.binary holds a valid boolean value', () => {
      describe('When findFirstInvalidDiffBinary', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[diff "MyDriver"]\n\tbinary = true\n');

          // Act
          const result = await findFirstInvalidDiffBinary(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe("Given a subsectionless [diff] binary holding a value git's boolean grammar refuses", () => {
      describe('When findFirstInvalidDiffBinary', () => {
        it('Then it returns undefined (an unrelated top-level key, not this per-driver tristate)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[diff]\n\tbinary = maybe\n');

          // Act
          const result = await findFirstInvalidDiffBinary(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given the key is absent', () => {
      describe('When findFirstInvalidDiffBinary', () => {
        it('Then it returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[diff "MyDriver"]\n\ttextconv = tool\n');

          // Act
          const result = await findFirstInvalidDiffBinary(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed value sits under a non-[diff] section', () => {
      describe('When findFirstInvalidDiffBinary', () => {
        it('Then it returns undefined (out of section)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, '[other "MyDriver"]\n\tbinary = maybe\n');

          // Act
          const result = await findFirstInvalidDiffBinary(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('Given [commit] gpgsign = true', () => {
    describe('When readConfig', () => {
      it('Then commit.gpgSign is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[commit]\n  gpgsign = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit?.gpgSign).toBe(true);
      });
    });
  });

  describe('Given [commit] cleanup', () => {
    describe('When readConfig', () => {
      it.each([
        ['strip', '[commit]\n  cleanup = strip\n', 'strip'],
        ['verbatim', '[commit]\n  cleanup = verbatim\n', 'verbatim'],
        ['scissors', '[commit]\n  cleanup = scissors\n', 'scissors'],
        ['nothing for an unknown word', '[commit]\n  cleanup = Bogus\n', undefined],
        ['nothing for another case', '[commit]\n  cleanup = Strip\n', undefined],
        [
          'the last mode git knows',
          '[commit]\n  cleanup = strip\n  cleanup = whitespace\n',
          'whitespace',
        ],
        [
          'the mode above an unknown word',
          '[commit]\n  cleanup = strip\n  cleanup = bogus\n',
          'strip',
        ],
        ['the mode above an empty word', '[commit]\n  cleanup = strip\n  cleanup =\n', 'strip'],
        ['the mode above default', '[commit]\n  cleanup = strip\n  cleanup = default\n', 'strip'],
        [
          'the mode of an earlier section',
          '[commit]\n  cleanup = scissors\n[user]\n  name = a\n[commit]\n  cleanup = bogus\n',
          'scissors',
        ],
        ['nothing for a mode under another key', '[commit]\n  template = verbatim\n', undefined],
      ])('Then commit.cleanup reads %s', async (_label, config, expected) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit?.cleanup).toBe(expected);
      });

      it('Then a valueless cleanup is not stored', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[commit]\n  cleanup\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit).toBeUndefined();
      });

      it('Then gpgsign and cleanup both populate commit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[commit]\n  gpgsign = true\n  cleanup = whitespace\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit).toEqual({ gpgSign: true, cleanup: 'whitespace' });
      });
    });
  });

  describe('Given [commit] with only a non-gpgsign key', () => {
    describe('When readConfig', () => {
      it('Then commit config stays undefined (only gpgsign populates it)', async () => {
        // Arrange — `template` is not gpgsign, so the commit sub-map must never be created.
        const ctx = createMemoryContext();
        await seed(ctx, '[commit]\n  template = /path/to/tpl\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit).toBeUndefined();
      });
    });
  });

  describe('Given [commit] gpgsign = false', () => {
    describe('When readConfig', () => {
      it('Then commit.gpgSign is false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[commit]\n  gpgsign = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit?.gpgSign).toBe(false);
      });
    });
  });

  describe('Given [tag] gpgSign = true', () => {
    describe('When readConfig', () => {
      it('Then tag.gpgSign is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[tag]\n  gpgSign = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.tag?.gpgSign).toBe(true);
      });
    });
  });

  describe('Given [tag] with only a non-gpgsign key', () => {
    describe('When readConfig', () => {
      it('Then tag config stays undefined (only gpgsign populates it)', async () => {
        // Arrange — `sort` is not gpgsign, so the tag sub-map must never be created.
        const ctx = createMemoryContext();
        await seed(ctx, '[tag]\n  sort = version:refname\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.tag).toBeUndefined();
      });
    });
  });

  describe('Given [pack] writeReverseIndex = true', () => {
    describe('When readConfig', () => {
      it('Then pack.writeReverseIndex is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  writeReverseIndex = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.writeReverseIndex).toBe(true);
      });
    });
  });

  describe('Given [pack] writeReverseIndex = false', () => {
    describe('When readConfig', () => {
      it('Then pack.writeReverseIndex is false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  writeReverseIndex = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.writeReverseIndex).toBe(false);
      });
    });
  });

  describe('Given [pack] writeReverseIndex is valueless', () => {
    describe('When readConfig', () => {
      it('Then pack.writeReverseIndex is true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  writeReverseIndex\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.writeReverseIndex).toBe(true);
      });
    });
  });

  describe('Given [pack] writeReverseIndex in mixed case', () => {
    describe('When readConfig', () => {
      it('Then the key is still matched and parsed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  WriteReverseIndex = true\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.writeReverseIndex).toBe(true);
      });
    });
  });

  describe('Given [pack] writeReverseIndex = 2', () => {
    describe('When readConfig', () => {
      it("Then pack.writeReverseIndex is true (git's integer arm: non-zero is true)", async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  writeReverseIndex = 2\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.writeReverseIndex).toBe(true);
      });
    });
  });

  describe('Given [pack] writeReverseIndex = 0', () => {
    describe('When readConfig', () => {
      it('Then pack.writeReverseIndex is false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  writeReverseIndex = 0\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.writeReverseIndex).toBe(false);
      });
    });
  });

  describe('Given no [pack] section', () => {
    describe('When readConfig', () => {
      it('Then config.pack is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack).toBeUndefined();
      });
    });
  });

  describe('Given a [pack] section with an unrelated key (not writeReverseIndex)', () => {
    describe('When readConfig', () => {
      it('Then config.pack is undefined — the key guard only matches writeReverseIndex', async () => {
        // Arrange — an always-true key guard would wrongly boolean-parse this
        // unrelated (but real git) pack.* key and populate pack.writeReverseIndex.
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  threads = 4\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack).toBeUndefined();
      });
    });
  });

  describe('Given [pack] window = 1k', () => {
    describe('When readConfig', () => {
      it('Then pack.window is 1024', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 1k\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.window).toBe(1024);
      });
    });
  });

  describe('Given [pack] window = 0', () => {
    describe('When readConfig', () => {
      it('Then pack.window is 0 — the disable-deltas value, not a falsy absence', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 0\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.window).toBe(0);
      });
    });
  });

  describe('Given [pack] window = -1', () => {
    describe('When readConfig', () => {
      it('Then pack.window is -1 — the other disable-deltas value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = -1\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.window).toBe(-1);
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — -1 is a legal C int, not a refusal', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = -1\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] window = -2147483648, the C int floor', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — the floor is inclusive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = -2147483648\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] window = 2147483647, the C int ceiling', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — the ceiling is inclusive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 2147483647\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] window is malformed', () => {
    describe('When readConfig', () => {
      it('Then pack.window is absent, not a guessed default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = abc\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.window).toBeUndefined();
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns the entry with reason invalid unit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.key).toBe('pack.window');
        expect(result?.value).toBe('abc');
        expect(result?.reason).toBe('invalid unit');
      });
    });

    describe('When assertValidPackIntConfig', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE carrying key/source/value/reason', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = abc\n');

        // Act
        let caught: unknown;
        try {
          await assertValidPackIntConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code === 'CONFIG_BAD_NUMERIC_VALUE') {
          expect(data.key).toBe('pack.window');
          expect(data.value).toBe('abc');
          expect(data.reason).toBe('invalid unit');
          expect(data.source).toMatch(/\/config$/);
        }
      });
    });
  });

  describe('Given a malformed window value under [core], not [pack]', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — the section guard excludes it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  window = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a malformed window value that appears before any section header', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — inSection starts false and only a matching [pack] header sets it', async () => {
        // Arrange — a pre-header bare key must NOT match. Mutant
        // (inSection=true) would wrongly check and return it.
        const ctx = createMemoryContext();
        await seed(ctx, '  window = abc\n[pack]\n  depth = 50\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a malformed depth value under [pack "x"], a subsectioned pack header', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — pack.<key> only ever binds the subsectionless [pack]', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack "x"]\n  depth = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a valid [pack] depth followed by a malformed [core] depth', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — a following header resets inSection, so the [core] entry is never checked', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = 50\n[core]\n  depth = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] window is valueless', () => {
    describe('When findFirstInvalidPackInt', () => {
      it("Then it is reported with value '' — a valueless entry has no token.value to report", async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('invalid unit');
        expect(result?.value).toBe('');
      });
    });
  });

  describe('Given [pack] window = 5.0', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it is reported with reason invalid unit — trailing garbage after the digits', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 5.0\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('invalid unit');
      });
    });
  });

  describe('Given [pack] window beyond the C int range', () => {
    describe('When readConfig', () => {
      it('Then pack.window is absent — the merge path applies the same C int ceiling', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 2147483648\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.window).toBeUndefined();
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns the entry with reason out of range', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 2147483648\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given [pack] window just below the C int min', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns the entry with reason out of range', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = -2147483649\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given [pack] window written in accepted alternate numeric forms', () => {
    describe('When findFirstInvalidPackInt', () => {
      it.each([
        { config: '[pack]\n  window = 1k\n', label: 'a k-suffixed value' },
        { config: '[pack]\n  window = 0x20\n', label: 'hex' },
        { config: '[pack]\n  window = 050\n', label: 'octal' },
        { config: '[pack]\n  window = +50\n', label: 'an explicit leading +' },
      ])('Then it accepts $label', async ({ config }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] window malformed on the first of two lines, valid on the second', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it still refuses — first-invalid-wins, not last-write-wins', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = abc\n  window = 50\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.value).toBe('abc');
        expect(result?.reason).toBe('invalid unit');
      });
    });
  });

  describe('Given [pack] window valid on the first of two lines, malformed on the second', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it refuses on the second entry', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  window = 50\n  window = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.value).toBe('abc');
        expect(result?.reason).toBe('invalid unit');
      });
    });
  });

  describe('Given [pack] depth = 1k', () => {
    describe('When readConfig', () => {
      it('Then pack.depth is 1024', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = 1k\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.depth).toBe(1024);
      });
    });
  });

  describe('Given [pack] depth = 0', () => {
    describe('When readConfig', () => {
      it('Then pack.depth is 0 — the disable-deltas value, not a falsy absence', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = 0\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.depth).toBe(0);
      });
    });
  });

  describe('Given [pack] depth = -1', () => {
    describe('When readConfig', () => {
      it('Then pack.depth is -1', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = -1\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.depth).toBe(-1);
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — -1 is a legal C int for depth too', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = -1\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] depth is malformed', () => {
    describe('When readConfig', () => {
      it('Then pack.depth is absent, not a guessed default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = abc\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.depth).toBeUndefined();
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns the entry with reason invalid unit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.key).toBe('pack.depth');
        expect(result?.value).toBe('abc');
        expect(result?.reason).toBe('invalid unit');
      });
    });

    describe('When assertValidPackIntConfig', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE carrying pack.depth', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = abc\n');

        // Act
        let caught: unknown;
        try {
          await assertValidPackIntConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code === 'CONFIG_BAD_NUMERIC_VALUE') {
          expect(data.key).toBe('pack.depth');
          expect(data.reason).toBe('invalid unit');
        }
      });
    });
  });

  describe('Given [pack] depth beyond the C int range', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns the entry with reason out of range', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = 2147483648\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given [pack] depth malformed on the first of two lines, valid on the second', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it still refuses — first-invalid-wins, not last-write-wins', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = abc\n  depth = 50\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.value).toBe('abc');
      });
    });
  });

  describe('Given [pack] depth valid on the first of two lines, malformed on the second', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it refuses on the second entry', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  depth = 50\n  depth = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.value).toBe('abc');
      });
    });
  });

  describe('Given [pack] windowMemory = 1k', () => {
    describe('When readConfig', () => {
      it('Then pack.windowMemory is 1024', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 1k\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.windowMemory).toBe(1024);
      });
    });
  });

  describe('Given [pack] windowMemory = 0', () => {
    describe('When readConfig', () => {
      it('Then pack.windowMemory is 0 — unlimited, not a falsy absence', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 0\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.windowMemory).toBe(0);
      });
    });
  });

  describe('Given [pack] windowMemory is malformed', () => {
    describe('When readConfig', () => {
      it('Then pack.windowMemory is absent, not a guessed default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = abc\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.windowMemory).toBeUndefined();
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns the all-lowercase key with reason invalid unit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.key).toBe('pack.windowmemory');
        expect(result?.value).toBe('abc');
        expect(result?.reason).toBe('invalid unit');
      });
    });

    describe('When assertValidPackIntConfig', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE carrying the all-lowercase key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = abc\n');

        // Act
        let caught: unknown;
        try {
          await assertValidPackIntConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code === 'CONFIG_BAD_NUMERIC_VALUE') {
          expect(data.key).toBe('pack.windowmemory');
          expect(data.reason).toBe('invalid unit');
        }
      });
    });
  });

  describe('Given [pack] windowMemory = -1', () => {
    describe('When readConfig', () => {
      it('Then pack.windowMemory is absent — negative refuses here, unlike window/depth', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = -1\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.windowMemory).toBeUndefined();
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it is reported with reason invalid unit, NOT out of range — the unsigned-long bound', async () => {
        // Arrange — the trap: window/depth accept -1 as their own disable-deltas
        // value; windowMemory has no sign at all, so the same value refuses here.
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = -1\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('invalid unit');
      });
    });
  });

  describe('Given an unsigned-long key holding a minus sign on a zero value', () => {
    const MINUS_ZERO_VALUES = ['-0', '-0k', '"\\t-0"'] as const;

    describe.each(MINUS_ZERO_VALUES)(
      'When findFirstInvalidPackInt reads pack.windowMemory = %s',
      (value) => {
        it('Then it is reported with reason invalid unit, as git refuses any minus sign', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[pack]\n  windowMemory = ${value}\n`);
          const sut = findFirstInvalidPackInt;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result?.key).toBe('pack.windowmemory');
          expect(result?.reason).toBe('invalid unit');
        });
      },
    );

    describe.each(MINUS_ZERO_VALUES)(
      'When findLastInvalidDeltaBaseCacheLimit reads %s',
      (value) => {
        it('Then it is reported with reason invalid unit', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[core]\n  deltaBaseCacheLimit = ${value}\n`);
          const sut = findLastInvalidDeltaBaseCacheLimit;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result?.reason).toBe('invalid unit');
        });
      },
    );

    describe.each(['packedGitWindowSize', 'packedGitLimit'])(
      'When findLastInvalidPackedGitBound reads core.%s = -0',
      (key) => {
        it('Then it is reported with reason invalid unit', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[core]\n  ${key} = -0\n`);
          const sut = findLastInvalidPackedGitBound;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result?.key).toBe(`core.${key.toLowerCase()}`);
          expect(result?.reason).toBe('invalid unit');
        });
      },
    );

    describe.each([
      ['-0', { key: 'core.bigfilethreshold', value: '-0', reason: 'invalid unit' }],
      ['valueless', { key: 'core.bigfilethreshold', value: '', reason: 'invalid unit' }],
      ['1m', undefined],
      ['absent', undefined],
    ] as const)('When findLastInvalidBigFileThreshold reads a %s entry', (label, expected) => {
      it('Then it reports exactly the entry git refuses', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const line = {
          '-0': '  bigFileThreshold = -0\n',
          valueless: '  bigFileThreshold\n',
          '1m': '  bigFileThreshold = 1m\n',
          absent: '',
        }[label];
        await seed(ctx, `[core]\n${line}`);
        const sut = findLastInvalidBigFileThreshold;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(
          result === undefined
            ? undefined
            : { key: result.key, value: result.value, reason: result.reason },
        ).toEqual(expected);
      });
    });

    describe('When readConfig reads core.bigFileThreshold = -0', () => {
      it('Then the threshold is absent, not zero', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bigFileThreshold = -0\n');
        const sut = readConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.core?.bigFileThreshold).toBeUndefined();
      });
    });
  });

  describe('Given [pack] windowMemory beyond the C int range but within its own unsigned long bound', () => {
    describe('When readConfig', () => {
      it('Then pack.windowMemory is 4294967296 — accepted where the same value is out of range for pack.depth', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 4294967296\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.windowMemory).toBe(4294967296);
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — the C int ceiling does not apply to this key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 4294967296\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] windowMemory = 18446744073709551615 (2**64-1, the unsigned long max)', () => {
    describe('When readConfig', () => {
      it("Then pack.windowMemory is accepted — real git's unsigned long allows the full 64-bit range", async () => {
        // Arrange — pinned against git 2.55.0: exit 0, accepted, unlike the
        // int64-bounded C `int` window/depth share. Precision above 2**53 is
        // known and acceptable — the value is a byte budget, and any figure
        // this large is unlimited in practice.
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 18446744073709551615\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.pack?.windowMemory).toBe(Number(BigInt('18446744073709551615')));
      });
    });

    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — within the unsigned long bound, not int64', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 18446744073709551615\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] windowMemory = 9223372036854775808 (int64 max + 1, the bound-separating value)', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined — accepted, proving the bound is unsigned long, not int64', async () => {
        // Arrange — one past parseGitInt's own int64 ceiling; pack.depth
        // refuses this exact value as out of range, windowMemory must not.
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 9223372036854775808\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [pack] windowMemory = 18446744073709551616 (2**64, one past the unsigned long max)', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it reports out of range — the uint64 ceiling, proving the bound is not unlimited', async () => {
        // Arrange — pinned against git 2.55.0: fatal, out of range.
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 18446744073709551616\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given [pack] windowMemory malformed on the first of two lines, valid on the second', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it still refuses — first-invalid-wins, not last-write-wins', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = abc\n  windowMemory = 8k\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.value).toBe('abc');
      });
    });
  });

  describe('Given [pack] windowMemory valid on the first of two lines, malformed on the second', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it refuses on the second entry', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  windowMemory = 8k\n  windowMemory = abc\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result?.value).toBe('abc');
      });
    });
  });

  describe('Given no [pack] section', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When assertValidPackIntConfig', () => {
      it('Then it resolves (no throw)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act + Assert
        await assertValidPackIntConfig(ctx);
      });
    });
  });

  describe('Given a [pack] section with an unrelated key holding a non-numeric value', () => {
    describe('When findFirstInvalidPackInt', () => {
      it('Then it is ignored — only window/depth/windowMemory are checked', async () => {
        // Arrange — without the key guard, `threads`'s own value would be
        // handed to `parseGitInt` and misreported under one of the pack keys.
        const ctx = createMemoryContext();
        await seed(ctx, '[pack]\n  threads = many\n');

        // Act
        const result = await findFirstInvalidPackInt(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto = 12000', () => {
    describe('When readConfig', () => {
      it('Then gc.auto is 12000', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 12000\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBe(12000);
      });
    });
  });

  describe('Given [gc] auto = 0', () => {
    describe('When readConfig', () => {
      it('Then gc.auto is 0 — the disable-every-heuristic value, not a falsy absence', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 0\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBe(0);
      });
    });
  });

  describe('Given [gc] auto just above the C int max (but within the 64-bit int grammar)', () => {
    describe('When readConfig', () => {
      it('Then config.gc is undefined — the merge path applies the same C int ceiling', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 3000000000\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto exactly at the C int max (merge path)', () => {
    describe('When readConfig', () => {
      it('Then gc.auto is 2147483647 — the ceiling is inclusive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 2147483647\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBe(2_147_483_647);
      });
    });
  });

  describe('Given [gc] auto just below the C int min (but within the 64-bit int grammar)', () => {
    describe('When readConfig', () => {
      it('Then config.gc is undefined — the merge path applies the same C int floor', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = -3000000000\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto exactly at the C int min (merge path)', () => {
    describe('When readConfig', () => {
      it('Then gc.auto is -2147483648 — the floor is inclusive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = -2147483648\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBe(-2_147_483_648);
      });
    });
  });

  describe('Given [gc] auto is malformed', () => {
    describe('When readConfig', () => {
      it('Then config.gc is undefined, not a guessed default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = abc\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc).toBeUndefined();
      });
    });

    describe('When findInvalidGcNumber', () => {
      it('Then it returns the entry with reason invalid unit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = abc\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result?.key).toBe('gc.auto');
        expect(result?.value).toBe('abc');
        expect(result?.reason).toBe('invalid unit');
      });
    });

    describe('When assertValidGcNumberConfig', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE carrying key/source/value/reason', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = abc\n');

        // Act
        let caught: unknown;
        try {
          await assertValidGcNumberConfig(ctx, 'auto', 'int');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code === 'CONFIG_BAD_NUMERIC_VALUE') {
          expect(data.key).toBe('gc.auto');
          expect(data.value).toBe('abc');
          expect(data.reason).toBe('invalid unit');
          expect(data.source).toMatch(/\/config$/);
        }
      });
    });
  });

  describe('Given [gc] auto beyond the C int range', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it returns the entry with reason out of range', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 99999999999999999999\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given an orphan auto key before any section header', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it is ignored — the orphan region is not inside [gc]', async () => {
        // Arrange — `inSection` must start `false`: an orphan entry (before
        // any header at all) is never inside `[gc]`, however it spells.
        const ctx = createMemoryContext();
        await seed(ctx, 'auto = 99999999999999999999\n[core]\n  bare = true\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a [gc] section with an unrelated key holding a non-numeric value', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it is ignored — only the auto key is checked, not every entry in the section', async () => {
        // Arrange — without the key guard, `pruneExpire`'s own (non-integer)
        // value would be handed to `parseGitInt` and misreported as gc.auto.
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  pruneExpire = 30.days.ago\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto just above the C int max (but within the 64-bit int grammar)', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it is reported out of range — the C int ceiling, not the 64-bit one, gates auto', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 3000000000\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given [gc] auto exactly at the C int max', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it is accepted — the ceiling is inclusive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = 2147483647\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto just below the C int min (but within the 64-bit int grammar)', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it is reported out of range — the C int floor, not the 64-bit one, gates auto', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = -3000000000\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result?.reason).toBe('out of range');
      });
    });
  });

  describe('Given [gc] auto exactly at the C int min', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it is accepted — the floor is inclusive', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = -2147483648\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto is valueless', () => {
    describe('When findInvalidGcNumber', () => {
      it("Then it is reported with value '' — a valueless entry has no token.value to report", async () => {
        // Arrange — a bare `auto` key (no `=`) parses to `token.value === null`;
        // the reported `value` falls back to `''`, never `null` or the literal token.
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result?.value).toBe('');
      });
    });
  });

  describe('Given no [gc] section', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When assertValidGcNumberConfig', () => {
      it('Then it resolves (no throw)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act + Assert
        await assertValidGcNumberConfig(ctx, 'auto', 'int');
      });
    });

    describe('When readConfig', () => {
      it('Then config.gc is undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc).toBeUndefined();
      });
    });
  });

  describe('Given [gc] auto under a [GC] block in a different case', () => {
    describe('When findInvalidGcNumber', () => {
      it('Then it reports the entry, because [GC] is [gc]', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[GC]\n  auto = abc\n');

        // Act
        const result = await findInvalidGcNumber(ctx, 'auto', 'int');

        // Assert
        expect(result?.key).toBe('gc.auto');
      });
    });
  });

  describe('Given [gc] pruneExpire = 30.days.ago', () => {
    describe('When readConfig', () => {
      it('Then gc.pruneExpire carries the raw string, unvalidated and with no default applied', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  pruneExpire = 30.days.ago\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.pruneExpire).toBe('30.days.ago');
      });
    });
  });

  describe('Given [gc] pruneExpire is valueless', () => {
    describe('When readConfig', () => {
      it('Then gc.pruneExpire is absent — a valueless key is treated as absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  pruneExpire\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.pruneExpire).toBeUndefined();
      });
    });
  });

  describe('Given [gc] worktreePruneExpire = 1.week.ago', () => {
    describe('When readConfig', () => {
      it('Then gc.worktreePruneExpire carries the raw string', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  worktreePruneExpire = 1.week.ago\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.worktreePruneExpire).toBe('1.week.ago');
      });
    });
  });

  describe('Given [gc] worktreePruneExpire is valueless', () => {
    describe('When readConfig', () => {
      it('Then the valueless line is skipped and the earlier value stands', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  worktreePruneExpire = 1.week.ago\n  worktreePruneExpire\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.worktreePruneExpire).toBe('1.week.ago');
      });
    });
  });

  describe('Given [gc] cruftPacks = false', () => {
    describe('When readConfig', () => {
      it('Then gc.cruftPacks is false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  cruftPacks = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.cruftPacks).toBe(false);
      });
    });
  });

  describe('Given [gc] cruftPacks is malformed', () => {
    describe('When readConfig', () => {
      it('Then config.gc is undefined, not a guessed default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  cruftPacks = maybe\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc).toBeUndefined();
      });
    });

    describe('When assertValidBooleanConfig is called for the gc section', () => {
      it('Then it refuses with CONFIG_BAD_BOOLEAN_VALUE carrying key/source/value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  cruftPacks = maybe\n');

        // Act
        let caught: unknown;
        try {
          await assertValidBooleanConfig(ctx, 'gc', undefined, ['cruftpacks']);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        if (data.code === 'CONFIG_BAD_BOOLEAN_VALUE') {
          expect(data.key).toBe('gc.cruftpacks');
          expect(data.value).toBe('maybe');
        }
      });
    });
  });

  describe('Given a malformed [gc] auto alongside a well-formed cruftPacks', () => {
    describe('When readConfig', () => {
      it('Then cruftPacks is set while auto stays absent — each key merges independently', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  auto = abc\n  cruftPacks = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc?.auto).toBeUndefined();
        expect(result.gc?.cruftPacks).toBe(false);
      });
    });
  });

  describe('Given a [gc] section with an unrelated key', () => {
    describe('When readConfig', () => {
      it('Then config.gc is undefined — the key guard only matches auto/pruneExpire/cruftPacks', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gc]\n  reflogExpire = 90\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gc).toBeUndefined();
      });
    });
  });

  describe('Given a config with a [push] gpgSign value', () => {
    describe('When readConfig', () => {
      it.each([
        { value: 'true', label: "push.gpgSign is 'true'" },
        { value: 'false', label: "push.gpgSign is 'false'" },
        { value: 'if-asked', label: "push.gpgSign is 'if-asked'" },
      ])('Then $label', async ({ value }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[push]\n  gpgSign = ${value}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.push?.gpgSign).toBe(value);
      });
    });
  });

  describe('Given a config with a [push] default value, When readConfig', () => {
    it.each([
      {
        config: '[push]\n  default = nothing\n',
        expected: 'nothing',
        label: "push.default is 'nothing'",
      },
      {
        config: '[push]\n  default = current\n',
        expected: 'current',
        label: "push.default is 'current'",
      },
      {
        config: '[push]\n  default = upstream\n',
        expected: 'upstream',
        label: "push.default is 'upstream'",
      },
      {
        config: '[push]\n  default = simple\n',
        expected: 'simple',
        label: "push.default is 'simple'",
      },
      {
        config: '[push]\n  default = matching\n',
        expected: 'matching',
        label: "push.default is 'matching'",
      },
      {
        config: '[push]\n  default = tracking\n',
        expected: 'upstream',
        label: "push.default is canonicalized to 'upstream' (deprecated alias)",
      },
      {
        config: '[push]\n  Default = simple\n',
        expected: 'simple',
        label: 'the Default key is matched case-insensitively',
      },
    ])('Then $label', async ({ config, expected }) => {
      // Arrange — git config keys are case-insensitive, so `Default` folds to `default`;
      // value matching stays case-sensitive (see the `Simple` (wrong case) test below).
      const ctx = createMemoryContext();
      await seed(ctx, config);

      // Act
      const result = await readConfig(ctx);

      // Assert
      expect(result.push?.default).toBe(expected);
    });
  });

  describe('Given a config with a [push] section that does not set a valid default, When readConfig', () => {
    it.each([
      {
        config: '[push]\n  default = Simple\n',
        label: 'push.default stays undefined (case-sensitive match)',
      },
      {
        config: '[push]\n  default = bogus\n',
        label: 'push.default stays undefined (lenient parse)',
      },
      {
        config: '[push]\n  foo = simple\n',
        label: 'push.default stays undefined (only the `default` key is read)',
      },
      { config: '[push]\n  gpgSign = true\n', label: 'push.default is undefined' },
    ])('Then $label', async ({ config }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, config);

      // Act
      const result = await readConfig(ctx);

      // Assert
      expect(result.push?.default).toBeUndefined();
    });
  });

  describe('Given a config that findInvalidPushDefault accepts, When findInvalidPushDefault', () => {
    it.each([
      { config: '[user]\n  name = Bob\n', label: 'no [push] section' },
      { config: '[push]\n  default = simple\n', label: 'default = simple (valid)' },
      {
        config: '[push]\n  default = tracking\n',
        label: 'default = tracking (legacy alias for upstream)',
      },
      { config: '[push]\n  default\n', label: 'default is valueless (treated as absent)' },
      {
        config: '  default = bogus\n[push]\n  default = simple\n',
        label: 'a bogus default entry before any section header (not inside [push])',
      },
    ])('Then returns undefined ($label)', async ({ config }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, config);

      // Act
      const result = await findInvalidPushDefault(ctx);

      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given [push] default = bogus (unrecognized value)', () => {
    describe('When findInvalidPushDefault', () => {
      it('Then returns the raw value, source, and line', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[user]\n  name = Bob\n[push]\n  default = bogus\n');

        // Act
        const result = await findInvalidPushDefault(ctx);

        // Assert
        expect(result?.key).toBe('push.default');
        expect(result?.value).toBe('bogus');
        expect(result?.line).toBe(4);
        expect(result?.source).toBe(`${ctx.layout.gitDir}/config`);
      });
    });
  });

  describe('Given [push] default = Simple (wrong case is invalid)', () => {
    describe('When findInvalidPushDefault', () => {
      it('Then returns the entry (case-sensitive match)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[push]\n  default = Simple\n');

        // Act
        const result = await findInvalidPushDefault(ctx);

        // Assert
        expect(result?.value).toBe('Simple');
      });
    });
  });

  describe('Given a valid default followed by an invalid one in the same [push] section', () => {
    describe('When findInvalidPushDefault', () => {
      it('Then returns the FIRST invalid entry, ignoring the earlier valid one', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[push]\n  default = current\n  default = bogus\n');

        // Act
        const result = await findInvalidPushDefault(ctx);

        // Assert
        expect(result?.value).toBe('bogus');
        expect(result?.line).toBe(3);
      });
    });
  });

  describe('Given a config with a [gpg] format value, When readConfig', () => {
    it.each([
      { value: 'openpgp', label: "gpg.format is 'openpgp'" },
      { value: 'ssh', label: "gpg.format is 'ssh'" },
      { value: 'x509', label: "gpg.format is 'x509'" },
    ])('Then $label', async ({ value }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `[gpg]\n  format = ${value}\n`);

      // Act
      const result = await readConfig(ctx);

      // Assert
      expect(result.gpg?.format).toBe(value);
    });
  });

  describe('Given [gpg] program = /usr/bin/gpg2', () => {
    describe('When readConfig', () => {
      it("Then gpg.program is '/usr/bin/gpg2'", async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gpg]\n  program = /usr/bin/gpg2\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gpg?.program).toBe('/usr/bin/gpg2');
      });
    });
  });

  describe('Given [gpg "ssh"] program = /usr/bin/ssh-keygen', () => {
    describe('When readConfig', () => {
      it("Then gpg.ssh.program is '/usr/bin/ssh-keygen'", async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gpg "ssh"]\n  program = /usr/bin/ssh-keygen\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gpg?.ssh?.program).toBe('/usr/bin/ssh-keygen');
      });
    });
  });

  describe('Given a config that does not populate [gpg], When readConfig', () => {
    it.each([
      {
        config: '[unknown]\n  format = ssh\n',
        label: 'gpg stays undefined (only the [gpg] section feeds gpg)',
      },
      {
        config: '[gpg]\n  minTrustLevel = marginal\n',
        label: 'gpg is undefined (an unrelated key sets neither format nor program)',
      },
      {
        config: '[gpg]\n  format = bogus\n',
        label: 'gpg is undefined (an unrecognised format value is not stored)',
      },
      {
        config: '[foo "ssh"]\n  program = /usr/bin/ssh-keygen\n',
        label: 'gpg is undefined (a non-gpg "ssh" subsection is not routed to gpg.ssh)',
      },
      {
        config: '[gpg "not-ssh"]\n  program = /usr/bin/ssh-keygen\n',
        label: 'gpg is undefined (only the "ssh" gpg subsection is recognised)',
      },
      {
        config: '[gpg "ssh"]\n  unrelated = /usr/bin/ssh-keygen\n',
        label: 'gpg is undefined (a non-program key under gpg.ssh is not stored)',
      },
    ])('Then $label', async ({ config }) => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, config);

      // Act
      const result = await readConfig(ctx);

      // Assert
      expect(result.gpg).toBeUndefined();
    });
  });

  describe('Given a config with none of the signing keys', () => {
    describe('When readConfig', () => {
      it('Then commit/tag/push/gpg are all undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n  bare = false\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.commit).toBeUndefined();
        expect(result.tag).toBeUndefined();
        expect(result.push).toBeUndefined();
        expect(result.gpg).toBeUndefined();
      });
    });
  });

  describe('Given a boolean-typed config field with a value git refuses', () => {
    describe('When readConfig', () => {
      it('Then core.bare is absent, not false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tbare = maybe\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBeUndefined();
      });

      it('Then core.bare is true for an integer-true value (2)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tbare = 2\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.bare).toBe(true);
      });

      it('Then push.gpgSign is absent, not a guessed default', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[push]\n\tgpgSign = maybe\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.push?.gpgSign).toBeUndefined();
      });

      it('Then core.logAllRefUpdates is absent for a malformed value', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tlogAllRefUpdates = maybe\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.logAllRefUpdates).toBeUndefined();
      });

      it("Then core.logAllRefUpdates still yields 'always' (pre-check ahead of the boolean parse)", async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tlogAllRefUpdates = always\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.logAllRefUpdates).toBe('always');
      });
    });
  });

  describe('Given every remaining boolean-typed field set to a value git refuses', () => {
    describe('When readConfig', () => {
      it.each([
        {
          config: '[core]\n\tsparseCheckout = maybe\n',
          label: 'core.sparseCheckout',
          read: (result: Awaited<ReturnType<typeof readConfig>>) => result.core?.sparseCheckout,
        },
        {
          config: '[core]\n\tsparseCheckoutCone = maybe\n',
          label: 'core.sparseCheckoutCone',
          read: (result: Awaited<ReturnType<typeof readConfig>>) => result.core?.sparseCheckoutCone,
        },
        {
          config: '[remote "origin"]\n\turl = u\n\tpromisor = maybe\n',
          label: 'remote.<n>.promisor',
          read: (result: Awaited<ReturnType<typeof readConfig>>) =>
            result.remote?.get('origin')?.promisor,
        },
        {
          config: '[submodule "libs/a"]\n\tactive = maybe\n',
          label: 'submodule.<n>.active',
          read: (result: Awaited<ReturnType<typeof readConfig>>) =>
            result.submodule?.get('libs/a')?.active,
        },
        {
          config: '[diff "upper"]\n\tcachetextconv = maybe\n',
          label: 'diff.<d>.cachetextconv',
          read: (result: Awaited<ReturnType<typeof readConfig>>) =>
            result.diff?.get('upper')?.cachetextconv,
        },
        {
          config: '[filter "f"]\n\trequired = maybe\n',
          label: 'filter.<d>.required',
          read: (result: Awaited<ReturnType<typeof readConfig>>) =>
            result.filter?.get('f')?.required,
        },
        {
          config: '[commit]\n\tgpgSign = maybe\n',
          label: 'commit.gpgSign',
          read: (result: Awaited<ReturnType<typeof readConfig>>) => result.commit?.gpgSign,
        },
        {
          config: '[tag]\n\tgpgSign = maybe\n',
          label: 'tag.gpgSign',
          read: (result: Awaited<ReturnType<typeof readConfig>>) => result.tag?.gpgSign,
        },
        {
          config: '[pack]\n\twriteReverseIndex = maybe\n',
          label: 'pack.writeReverseIndex (the whole pack bucket stays absent)',
          read: (result: Awaited<ReturnType<typeof readConfig>>) => result.pack,
        },
        {
          config: '[gc]\n\tcruftPacks = maybe\n',
          label: 'gc.cruftPacks (the whole gc bucket stays absent)',
          read: (result: Awaited<ReturnType<typeof readConfig>>) => result.gc,
        },
      ])('Then $label is absent, not a guessed default', async ({ config, read }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(read(result)).toBeUndefined();
      });
    });
  });

  describe.each([
    ['auto', 'auto'],
    ['AUTO', 'auto'],
    ['no', 'full'],
    ['false', 'full'],
    ['off', 'full'],
    ['', 'full'],
    ['4', 4],
    ['12', 12],
    ['39', 39],
    ['40', 40],
    ['64', 64],
    ['1k', 1024],
    ['2147483647', 2147483647],
  ] as const)('Given core.abbrev = %j', (raw, expected) => {
    describe('When readConfig', () => {
      it(`Then abbrev is ${JSON.stringify(expected)}`, async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n\tabbrev = ${raw}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.abbrev).toBe(expected);
      });
    });
  });

  describe.each(['3', '0', '-1', 'true', 'abc'])('Given an unusable core.abbrev = %s', (raw) => {
    describe('When readConfig', () => {
      it('Then abbrev stays absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n\tabbrev = ${raw}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.core?.abbrev).toBeUndefined();
      });
    });
  });

  describe.each([
    ['3', 'out of range'],
    ['0', 'out of range'],
    ['-1', 'out of range'],
    ['2147483648', 'out of range'],
    ['true', 'invalid unit'],
    ['abc', 'invalid unit'],
  ] as const)('Given core.abbrev = %s', (raw, reason) => {
    describe('When assertValidAbbrevConfig', () => {
      it('Then it refuses with CONFIG_BAD_NUMERIC_VALUE carrying key/value/reason', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n\tabbrev = ${raw}\n`);

        // Act
        let caught: unknown;
        try {
          await assertValidAbbrevConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code === 'CONFIG_BAD_NUMERIC_VALUE') {
          expect(data.key).toBe('core.abbrev');
          expect(data.value).toBe(raw);
          expect(data.reason).toBe(reason);
          expect(data.source).toMatch(/\/config$/);
        }
      });
    });
  });

  describe('Given a valueless core.abbrev key', () => {
    describe('When assertValidAbbrevConfig', () => {
      it('Then it refuses with CONFIG_MISSING_VALUE carrying key and line', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tbare = false\n\tabbrev\n');

        // Act
        let caught: unknown;
        try {
          await assertValidAbbrevConfig(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as TsgitError).data;
        expect(data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'core.abbrev', line: 3 });
        expect((data as { source: string }).source).toMatch(/\/config$/);
      });
    });
  });

  describe.each(['auto', 'no', '4', '12'])('Given a usable core.abbrev = %s', (raw) => {
    describe('When assertValidAbbrevConfig', () => {
      it('Then it resolves', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n\tabbrev = ${raw}\n`);

        // Act
        const result = assertValidAbbrevConfig(ctx);

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });

  describe.each([
    ['2', 'out of range'],
    ['3', 'out of range'],
    ['0', 'out of range'],
    ['-1', 'out of range'],
    ['99999999999', 'out of range'],
    ['abc', 'invalid unit'],
  ] as const)('Given an unusable core.abbrev = %s on line 3', (raw, reason) => {
    describe('When findFirstInvalidAbbrev', () => {
      it('Then it answers the numeric refusal with key, source, line, value and reason', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[core]\n\tbare = false\n\tabbrev = ${raw}\n`);
        const sut = findFirstInvalidAbbrev;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({
          kind: 'numeric',
          entry: {
            key: 'core.abbrev',
            source: `${ctx.layout.gitDir}/config`,
            line: 3,
            value: raw,
            reason,
          },
        });
      });
    });
  });

  describe('Given a valueless core.abbrev on line 3', () => {
    describe('When findFirstInvalidAbbrev', () => {
      it('Then it answers the valueless refusal with its line', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tbare = false\n\tabbrev\n');
        const sut = findFirstInvalidAbbrev;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({
          kind: 'valueless',
          entry: { key: 'core.abbrev', source: `${ctx.layout.gitDir}/config`, line: 3 },
        });
      });
    });
  });

  describe('Given two unusable core.abbrev entries between good ones', () => {
    describe('When findFirstInvalidAbbrev', () => {
      it('Then it answers the first unusable entry', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[core]\n\tabbrev = 7\n\tabbrev = abc\n\tabbrev = 2\n\tabbrev = 12\n');
        const sut = findFirstInvalidAbbrev;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result?.entry).toMatchObject({ line: 3, value: 'abc' });
      });
    });
  });

  describe.each([
    '[core]\n\tabbrev =\n',
    '[core]\n\tabbrev = off\n',
    '[core]\n\tabbrev = no\n',
    '[core]\n\tabbrev = 1k\n',
    '[core]\n\tabbrev = 40\n',
    '[core]\n\tabbrev = 41\n',
    '[core]\n\tabbrev = auto\n',
    '[core]\n\tbare = false\n',
  ])('Given the usable config %j', (config) => {
    describe('When findFirstInvalidAbbrev', () => {
      it('Then it answers no refusal', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, config);
        const sut = findFirstInvalidAbbrev;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a [mailmap] section with file and blob', () => {
    describe('When readConfig', () => {
      it('Then both strings populate their own fields', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[MailMap]\n\tfile = /etc/map\n\tBlob = HEAD:.mailmap\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.mailmap).toEqual({ file: '/etc/map', blob: 'HEAD:.mailmap' });
      });
    });
  });

  describe('Given a [mailmap] section with only a valueless key and an unknown key', () => {
    describe('When readConfig', () => {
      it('Then mailmap stays absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[mailmap]\n\tfile\n\tother = x\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.mailmap).toBeUndefined();
      });
    });
  });

  describe('Given a [trailer] section with separators and two keyed token subsections', () => {
    describe('When readConfig', () => {
      it('Then separators and each token key are read, the subsection name staying verbatim', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[trailer]\n\tseparators = :=\n[trailer "Fix"]\n\tkey = Fixes-Bug\n[trailer "ack"]\n\tKey = Reviewed-by\n\tcommand = ignored\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.trailer?.separators).toBe(':=');
        expect([...(result.trailer?.keys ?? [])]).toEqual([
          ['Fix', 'Fixes-Bug'],
          ['ack', 'Reviewed-by'],
        ]);
      });
    });
  });

  describe('Given a [trailer] section with only a valueless separators and an unknown key', () => {
    describe('When readConfig', () => {
      it('Then trailer stays absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[trailer]\n\tseparators\n\tother = x\n[trailer "t"]\n\tkey\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.trailer).toBeUndefined();
      });
    });
  });

  describe('Given a token subsection holding one trailer key', () => {
    describe('When readConfig', () => {
      it.each([
        { key: 'key', expected: 'x' },
        { key: 'command', expected: undefined },
        { key: 'cmd', expected: undefined },
        { key: 'where', expected: undefined },
        { key: 'ifexists', expected: undefined },
        { key: 'ifmissing', expected: undefined },
      ])('Then $key names the token', async ({ key, expected }) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[trailer "Acked"]\n\t${key} = x\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect([...(result.trailer?.keys ?? [])]).toEqual([['Acked', expected]]);
      });
    });
  });

  describe('Given a token subsection holding a valueless placement key', () => {
    describe('When readConfig', () => {
      it.each(['where', 'ifexists', 'ifmissing'])('Then %s names the token', async (key) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[trailer "Acked"]\n\t${key}\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect([...(result.trailer?.keys ?? [])]).toEqual([['Acked', undefined]]);
      });
    });
  });

  describe('Given a token subsection holding nothing that names a token', () => {
    describe('When readConfig', () => {
      it.each(['key', 'command', 'cmd', 'foo = x'])(
        'Then %s leaves trailer absent',
        async (line) => {
          // Arrange
          const ctx = createMemoryContext();
          await seed(ctx, `[trailer "Acked"]\n\t${line}\n`);

          // Act
          const result = await readConfig(ctx);

          // Assert
          expect(result.trailer).toBeUndefined();
        },
      );
    });
  });

  describe('Given a token subsection holding a trailer key in upper case', () => {
    describe('When readConfig', () => {
      it('Then the token is named', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[trailer "Acked"]\n\tWHERE = end\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect([...(result.trailer?.keys ?? [])]).toEqual([['Acked', undefined]]);
      });
    });
  });

  describe('Given a token named again in another case after another token', () => {
    describe('When readConfig', () => {
      it('Then it keeps its first spelling and place and the last key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[trailer "Acked"]\n\tkey = A\n[trailer "other"]\n\twhere = end\n[trailer "ACKED"]\n\tkey = B\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect([...(result.trailer?.keys ?? [])]).toEqual([
          ['Acked', 'B'],
          ['other', undefined],
        ]);
      });
    });
  });

  describe('Given two tokens that differ only by the case of a letter outside ASCII', () => {
    describe('When readConfig', () => {
      it.each([
        ['\u00e9', '\u00c9'],
        ['k', '\u212a'],
      ])('Then %s and %s are two tokens', async (first, second) => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, `[trailer "${first}"]\n\tkey = A\n[trailer "${second}"]\n\tkey = B\n`);

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect([...(result.trailer?.keys ?? [])]).toEqual([
          [first, 'A'],
          [second, 'B'],
        ]);
      });
    });
  });

  describe('Given a keyed token followed by a placement key of the same token', () => {
    describe('When readConfig', () => {
      it('Then the key stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[trailer "Acked"]\n\tkey = A\n\twhere = end\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect([...(result.trailer?.keys ?? [])]).toEqual([['Acked', 'A']]);
      });
    });
  });

  describe('Given an unrelated section with a subsection holding a key entry', () => {
    describe('When readConfig', () => {
      it('Then trailer stays absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[other "Fix"]\n\tkey = Fixes-Bug\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.trailer).toBeUndefined();
      });
    });
  });

  describe('Given an unrelated subsectionless section holding a separators entry', () => {
    describe('When readConfig', () => {
      it('Then trailer stays absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[other]\n\tseparators = :=\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.trailer).toBeUndefined();
      });
    });
  });

  describe('Given a [gpg "ssh"] section with a valueless program', () => {
    describe('When readConfig', () => {
      it('Then gpg stays absent', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[gpg "ssh"]\n\tprogram\n');

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gpg).toBeUndefined();
      });
    });
  });

  describe('Given a remote with a valueless key other than partialclonefilter', () => {
    describe('When findFirstPromisorConfigRefusal', () => {
      it('Then it finds no refusal', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(ctx, '[remote "a"]\n\turl\n');
        const sut = findFirstPromisorConfigRefusal;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a [gpg "ssh"] section with program, allowedSignersFile and revocationFile', () => {
    describe('When readConfig', () => {
      it('Then all three populate gpg.ssh beside each other', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seed(
          ctx,
          '[gpg "ssh"]\n\tprogram = ssh-keygen\n\tAllowedSignersFile = /a/signers\n\trevocationFile = /a/revoked\n',
        );

        // Act
        const result = await readConfig(ctx);

        // Assert
        expect(result.gpg?.ssh).toEqual({
          program: 'ssh-keygen',
          allowedSignersFile: '/a/signers',
          revocationFile: '/a/revoked',
        });
      });
    });
  });
});

describe('Given a remote whose name begins with /', () => {
  const SLASH_CONFIG =
    '[remote "/x"]\n\turl = u\n\tFetch = +refs/heads/*:refs/remotes/x/*\n\tvalueless\n' +
    '[remote "y"]\n\turl = v\n[remote "/w"]\n';

  describe('When readConfig', () => {
    it('Then only the other remotes are registered, as git never registers it', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, SLASH_CONFIG);
      const sut = readConfig;

      // Act
      const result = await sut(ctx);

      // Assert
      expect([...(result.remote?.keys() ?? [])]).toEqual(['y']);
    });
  });

  describe('When walkRemoteTable', () => {
    it('Then it warns once per entry of that remote, with its lower-cased key, in config order', async () => {
      // Arrange
      const base = createMemoryContext();
      await seed(base, SLASH_CONFIG);
      const warn = vi.fn();
      const ctx: Context = { ...base, logger: { warn } };
      const sut = walkRemoteTable;

      // Act
      await sut(ctx, () => undefined);

      // Assert
      expect(warn.mock.calls).toEqual(
        ['url', 'fetch', 'valueless'].map((key) => [
          "readRemoteConfig: config remote shorthand cannot begin with '/'",
          { remote: '/x', key },
        ]),
      );
    });

    it('Then it checks every other named-remote entry, in config order, key lower-cased', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seed(ctx, `${SLASH_CONFIG}[remote]\n\tpushDefault = y\n[remote "z"]\n\tFetch\n`);
      const checked: unknown[] = [];
      const sut = walkRemoteTable;

      // Act
      await sut(ctx, (entry) => checked.push(entry));

      // Assert
      expect(checked).toEqual([
        { remote: 'y', key: 'url', value: 'v' },
        { remote: 'z', key: 'fetch', value: null },
      ]);
    });

    it('Then a throwing check stops the walk before any later entry warns', async () => {
      // Arrange
      const base = createMemoryContext();
      await seed(base, '[remote "y"]\n\turl = v\n[remote "/w"]\n\turl = u\n');
      const warn = vi.fn();
      const ctx: Context = { ...base, logger: { warn } };
      const sut = walkRemoteTable;

      // Act
      const [outcome] = await Promise.allSettled([
        sut(ctx, () => {
          throw new Error('dies here');
        }),
      ]);

      // Assert
      expect((outcome as PromiseRejectedResult).reason.message).toBe('dies here');
      expect(warn).not.toHaveBeenCalled();
    });
  });
});

describe('Given only remotes whose names do not begin with /', () => {
  describe('When walkRemoteTable', () => {
    it('Then it warns nothing', async () => {
      // Arrange
      const base = createMemoryContext();
      await seed(
        base,
        '[remote "y"]\n\turl = v\n[remote]\n\tpushDefault = y\n[core]\n\tbare = false\n',
      );
      const warn = vi.fn();
      const ctx: Context = { ...base, logger: { warn } };
      const sut = walkRemoteTable;

      // Act
      await sut(ctx, () => undefined);

      // Assert
      expect(warn).not.toHaveBeenCalled();
    });
  });
});

const seedBytes = async (ctx: Context, latin1: string): Promise<string> => {
  const path = `${ctx.layout.gitDir}/config`;
  await ctx.fs.write(path, Buffer.from(latin1, 'latin1'));
  return path;
};

describe('Given a config holding a byte that is not UTF-8', () => {
  beforeEach(() => {
    __resetConfigCacheForTests();
  });

  describe('When readConfig', () => {
    it('Then the branch entry is under the escaped name, with its escaped merge', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedBytes(ctx, '[branch "caf\xe9"]\n\tmerge = refs/heads/caf\xe9\n');
      const sut = readConfig;

      // Act
      const result = await sut(ctx);

      // Assert
      expect([...(result.branch ?? [])]).toEqual([
        ['caf\uDCE9', { merge: 'refs/heads/caf\uDCE9', merges: ['refs/heads/caf\uDCE9'] }],
      ]);
    });
  });

  describe('When a valueless key is looked up in the file at a path', () => {
    it('Then the entry under the escaped subsection is found on its line', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const path = await seedBytes(ctx, '[branch "caf\xe9"]\n\tmerge\n');
      const sut = findFirstValuelessEntryAt;

      // Act
      const result = await sut(ctx, path, 'branch', 'caf\uDCE9', ['merge']);

      // Assert
      expect(result).toEqual({ key: 'branch.caf\uDCE9.merge', source: path, line: 2 });
    });
  });

  describe('When a boolean is looked up in the file at a path', () => {
    it('Then the refused value comes back with its escape', async () => {
      // Arrange
      const ctx = createMemoryContext();
      const path = await seedBytes(ctx, '[core]\n\tfilemode = n\xe9\n');
      const sut = findFirstInvalidBooleanAt;

      // Act
      const result = await sut(ctx, path, 'core', ['filemode']);

      // Assert
      expect(result).toEqual({
        key: 'core.filemode',
        source: path,
        line: 2,
        value: 'n\uDCE9',
      });
    });
  });

  describe('When the file starts with a byte order mark and the memory adapter reads it', () => {
    it('Then the first section is read as before, its value with the escape', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedBytes(ctx, '\xef\xbb\xbf[core]\n\texcludesfile = caf\xe9\n');
      const sut = readConfig;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result.core).toEqual({ excludesFile: 'caf\uDCE9' });
    });
  });
});
