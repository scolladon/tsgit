/**
 * Cross-tool interop — git-config readback. tsgit's `updateConfigEntries`
 * writes `.git/config` text; canonical `git config --list -z` parses it
 * and surfaces the key/value pairs. The write-parity group additionally
 * compares raw bytes — tsgit's written entry must be byte-identical to
 * git's for every special-character value in the matrix.
 *
 * @proves
 *   surface:        config
 *   bucket:         cross-tool-interop
 *   unique:         .git/config readable by git config --list with matching keys; quoted-value bytes + refusal
 *   interopSurface: config
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  configGetAll,
  configGetRegexp,
  configList,
  configRemoveSection,
  configRenameSection as configRenameSectionCmd,
  configSet,
  configUnset,
  configUnsetAll,
} from '../../src/application/commands/config.js';
import { remoteAdd } from '../../src/application/commands/remote.js';
import { readConfig } from '../../src/application/primitives/config-read.js';
import { getConfigValue } from '../../src/application/primitives/config-scoped-read.js';
import { assertOperationalRepository } from '../../src/application/primitives/internal/repo-state.js';
import {
  type ConfigOperation,
  removeConfigSection,
  renameConfigSection,
  setConfigEntry,
  unsetConfigEntry,
  updateConfigEntries,
  updateConfigOperations,
} from '../../src/application/primitives/update-config.js';
import { parseConfigKey } from '../../src/domain/commands/config-key.js';
import { TsgitError } from '../../src/domain/error.js';
import type { Context } from '../../src/ports/context.js';
import {
  GIT_AVAILABLE,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitBytes,
  tryRunGit,
  tryRunGitWithExit,
} from './interop-helpers.js';

const parseGitConfigList = (raw: string): ReadonlyMap<string, ReadonlyArray<string>> => {
  // `git config --list -z` emits NUL-terminated entries, each newline-
  // separated into "<key>\n<value>". The final entry has no trailing NUL
  // in some git versions, so we filter empties.
  const out = new Map<string, string[]>();
  for (const entry of raw.split('\0').filter((s) => s.length > 0)) {
    const nl = entry.indexOf('\n');
    if (nl === -1) continue;
    const key = entry.slice(0, nl);
    const value = entry.slice(nl + 1);
    const existing = out.get(key);
    if (existing === undefined) out.set(key, [value]);
    else existing.push(value);
  }
  return out;
};

/**
 * Extract the text that starts at the `[test]` section header in a git
 * config file — i.e., everything from `[test]` onward. This lets the
 * byte comparison ignore the differing `[core]` preambles produced by
 * tsgit and canonical git while still being byte-exact for the entry.
 */
const extractTestSection = (content: string): string => {
  const idx = content.indexOf('[test]');
  if (idx === -1) return '';
  return content.slice(idx);
};

/**
 * Extract the text that starts at the first `[test ` (with a space, i.e.
 * a subsectioned `[test "..."]` header) in a git config file. Used by the
 * subsection write-parity matrix to ignore the differing preambles while
 * still being byte-exact for the subsectioned section.
 */
const extractSubsectionedTestSection = (content: string): string => {
  const idx = content.indexOf('[test "');
  if (idx === -1) return '';
  return content.slice(idx);
};

describe.skipIf(!GIT_AVAILABLE)('config interop', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('config');
    initBothRepos(pair.peer, pair.ours);
  });

  afterEach(async () => {
    await pair.dispose();
  });

  describe('Given several config entries (single + multi-value)', () => {
    describe('When tsgit writes the config and canonical git reads it back', () => {
      it('Then git config --list surfaces every key with the expected value(s)', async () => {
        // Arrange
        const sut = createNodeContext({ workDir: pair.ours });

        // Act
        await updateConfigEntries(sut, [
          { section: 'user', key: 'name', value: 'Ada' },
          { section: 'user', key: 'email', value: 'ada@example.com' },
          { section: 'core', key: 'repositoryformatversion', value: '0' },
        ]);

        // Assert — readback agrees on every key
        // `--local` scopes readback to .git/config; otherwise the user's
        // global config bleeds into the result on developer machines.
        const raw = runGit(['-C', pair.ours, 'config', '--local', '--list', '-z']);
        const parsed = parseGitConfigList(raw);
        expect(parsed.get('user.name')).toEqual(['Ada']);
        expect(parsed.get('user.email')).toEqual(['ada@example.com']);
        expect(parsed.get('core.repositoryformatversion')).toEqual(['0']);
      });
    });
  });

  // Values that exercise every branch of git's write_pair grammar:
  // ';', '#', leading space, trailing space, '"', '\', LF, TAB, CR, \x01, combo.
  const WRITE_PARITY_MATRIX: ReadonlyArray<{ label: string; value: string }> = [
    { label: 'semicolon', value: 'a;b' },
    { label: 'hash', value: 'a#b' },
    { label: 'leading space', value: ' a' },
    { label: 'trailing space', value: 'a ' },
    { label: 'double-quote', value: 'a"b' },
    { label: 'backslash', value: 'a\\b' },
    { label: 'LF', value: 'a\nb' },
    { label: 'TAB', value: 'a\tb' },
    { label: 'CR', value: 'a\rb' },
    { label: 'x01', value: 'a\x01b' },
    { label: 'combo (;, space-edges, quote, backslash)', value: 'a; b"c\\d ' },
  ];

  describe('Given a special-character value from the write_pair matrix', () => {
    describe('When tsgit and canonical git each write test.v into their own repo', () => {
      it.each(WRITE_PARITY_MATRIX)(
        'Then the [test] section bytes are identical for value "$label"',
        async ({ value }) => {
          // Arrange
          const ctx = createNodeContext({ workDir: pair.ours });

          // Act
          await setConfigEntry({ ctx, key: 'test.v', value });
          runGit(['-C', pair.peer, 'config', '--local', 'test.v', value]);

          // Assert — byte-identical [test] section in both repos
          const oursConfig = await readFile(path.join(pair.ours, '.git', 'config'), 'utf8');
          const peerConfig = await readFile(path.join(pair.peer, '.git', 'config'), 'utf8');
          expect(extractTestSection(oursConfig)).toBe(extractTestSection(peerConfig));

          // Assert — git reads tsgit's written file back to the original value
          const readback = runGit(['-C', pair.ours, 'config', '--local', '--get', 'test.v']);
          expect(readback).toBe(`${value}\n`);
        },
      );
    });
  });

  describe('Given a config whose section names vary in case', () => {
    describe('When both tsgit and git resolve the affected keys', () => {
      it('Then section names match case-insensitively and subsections stay case-sensitive', async () => {
        // Arrange — git lower-cases the SECTION name but keeps the SUBSECTION
        // verbatim, so `[CORE]` is `[core]` while `[remote "Origin"]` is not
        // `[remote "origin"]`. tsgit must agree on both halves.
        const configContent = `${[
          '[core]',
          '\trepositoryformatversion = 0',
          '[CORE]',
          '\tbare = false',
          '[REMOTE "origin"]',
          '\turl = https://example.com/upper.git',
          '[remote "Origin"]',
          '\turl = https://example.com/mixed.git',
        ].join('\n')}\n`;
        await writeFile(path.join(pair.ours, '.git', 'config'), configContent, 'utf8');

        // Act + Assert — per key, tsgit's resolved value equals git's.
        const keys = ['core.bare', 'remote.origin.url', 'remote.Origin.url'];
        for (const key of keys) {
          const ctx = createNodeContext({ workDir: pair.ours });
          const gitResult = tryRunGit(['-C', pair.ours, 'config', '--local', '--get', key]);
          expect(gitResult.ok, `git rejected key ${key}: ${gitResult.stderr}`).toBe(true);
          const gitValue = gitResult.stdout.endsWith('\n')
            ? gitResult.stdout.slice(0, -1)
            : gitResult.stdout;
          const ours = await getConfigValue({ ctx, key, scope: 'local' });
          expect(ours.value, `tsgit value for ${key}`).toBe(gitValue);
        }
      });
    });
  });

  describe('Given a hand-written exotic config in a fresh repo', () => {
    describe('When both tsgit and git read each key', () => {
      it('Then getConfigValue matches git config --get byte-for-byte per key', async () => {
        // Arrange — write an exotic config covering quote toggling, backspace escape,
        // continuation with preserved leading ws, escaped-backslash-at-EOL, CRLF, VT.
        // VT = \x0b; CRLF uses \r\n in the raw string.
        const configContent = `${[
          '[core]',
          '\trepositoryformatversion = 0',
          '[test]',
          '\tv1 = a" b "c',
          '\tv2 = a\\"b',
          '\tv3 = a\\bb',
          '\tv4 = a\\',
          '   b',
          '\tv5 = a\\\\',
          '\tv6 = ab\r',
          '\tv7 = a\x0b',
        ].join('\n')}\n`;

        await writeFile(path.join(pair.ours, '.git', 'config'), configContent, 'utf8');

        // Act + Assert — per key, tsgit value equals git value (strip one trailing LF from git)
        const keys = ['test.v1', 'test.v2', 'test.v3', 'test.v4', 'test.v5', 'test.v6', 'test.v7'];
        for (const key of keys) {
          const ctx = createNodeContext({ workDir: pair.ours });
          const gitResult = tryRunGit(['-C', pair.ours, 'config', '--local', '--get', key]);
          expect(gitResult.ok, `git rejected key ${key}: ${gitResult.stderr}`).toBe(true);
          // Strip exactly one trailing LF (git appends it); do NOT trim other whitespace.
          const gitValue = gitResult.stdout.endsWith('\n')
            ? gitResult.stdout.slice(0, -1)
            : gitResult.stdout;

          const tsgitResult = await getConfigValue({ ctx, key, scope: 'local' });
          expect(tsgitResult.value, `tsgit value for ${key}`).toBe(gitValue);
        }
      });
    });
  });

  // Malformed value-line forms git refuses with "bad config line 4" (line 1 =
  // [core], line 2 = \trepositoryformatversion = 0, line 3 = [test], line 4 = bad value).
  const MALFORMED_VALUE_READ_MATRIX: ReadonlyArray<{ label: string; configContent: string }> = [
    {
      label: 'unknown escape',
      configContent: '[core]\n\trepositoryformatversion = 0\n[test]\n\tv = a\\xb\n',
    },
    {
      label: 'unclosed quote',
      configContent: '[core]\n\trepositoryformatversion = 0\n[test]\n\tv = "a\n',
    },
  ];

  describe('Given a config file with a malformed value line', () => {
    describe('When git and tsgit parse the file', () => {
      it.each(MALFORMED_VALUE_READ_MATRIX)(
        'Then both refuse with the same physical line number for "$label"',
        async ({ configContent }) => {
          // Arrange
          await writeFile(path.join(pair.ours, '.git', 'config'), configContent, 'utf8');

          // Act — canonical git
          const gitResult = tryRunGit(['-C', pair.ours, 'config', '--local', '--get', 'test.v']);

          // Assert — git exits non-zero with bad config line N
          expect(gitResult.ok).toBe(false);
          const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
          expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
          const gitLine = Number((lineMatch as RegExpExecArray)[1]);

          // Act — tsgit (fresh context to bypass cache)
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            await readConfig(ctx);
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
            else throw err;
          }

          // Assert — tsgit throws CONFIG_PARSE_ERROR with the same line number
          expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_PARSE_ERROR');
          if (data.code === 'CONFIG_PARSE_ERROR') {
            expect(data.line).toBe(gitLine);
          }
        },
      );
    });
  });

  describe('Given a config file whose first line chains a header to a malformed span', () => {
    describe('When git and tsgit parse the file', () => {
      it('Then both refuse on line 1 and tsgit names the ours config as the source', async () => {
        // Arrange — `[a][b` chains a valid header to an unclosed second span;
        // git refuses with `bad config line 1`.
        const configContent = '[a][b\n';
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(oursConfigPath, configContent, 'utf8');

        // Act — canonical git
        const gitResult = tryRunGit(['-C', pair.ours, 'config', '--local', '--get', 'test.v']);

        // Assert — git exits non-zero with bad config line 1
        expect(gitResult.ok).toBe(false);
        const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
        expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
        const gitLine = Number((lineMatch as RegExpExecArray)[1]);
        expect(gitLine).toBe(1);

        // Act — tsgit (fresh context to bypass cache)
        const ctx = createNodeContext({ workDir: pair.ours });
        let tsgitError: TsgitError | undefined;
        try {
          await readConfig(ctx);
        } catch (err) {
          if (err instanceof TsgitError) tsgitError = err;
          else throw err;
        }

        // Assert — tsgit refuses on the same 1-based line and names the source
        expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
        const data = (tsgitError as TsgitError).data;
        expect(data.code).toBe('CONFIG_PARSE_ERROR');
        if (data.code === 'CONFIG_PARSE_ERROR') {
          expect(data.line).toBe(gitLine);
          expect(data.line).toBe(1);
          expect(data.source).toBe(oursConfigPath);
        }
      });
    });
  });

  const SUBSECTION_WRITE_MATRIX: ReadonlyArray<{
    label: string;
    subsection: string;
  }> = [
    { label: 'double-quote', subsection: 'a"b' },
    { label: 'backslash', subsection: 'a\\b' },
    { label: 'bracket', subsection: 'a]b' },
    { label: 'hash', subsection: 'a#b' },
    { label: 'space', subsection: 'a b' },
    { label: 'CR', subsection: 'a\rb' },
    { label: 'combo (quote, backslash, bracket)', subsection: 'a"b\\c]d' },
  ];

  describe('Given a subsection name from the write-parity matrix', () => {
    describe('When tsgit and canonical git each write test.<sub>.v into their own repo', () => {
      it.each(SUBSECTION_WRITE_MATRIX)(
        'Then the [test "..."] section bytes are identical for subsection "$label"',
        async ({ subsection }) => {
          // Arrange
          const ctx = createNodeContext({ workDir: pair.ours });

          // Act — tsgit writes via updateConfigEntries (section/subsection split
          // avoids parseConfigKey rejection of dots/special chars in the key string)
          await updateConfigEntries(ctx, [{ section: 'test', subsection, key: 'v', value: 'v' }]);

          // Act — canonical git writes to its own repo
          runGit(['-C', pair.peer, 'config', '--local', `test.${subsection}.v`, 'v']);

          // Assert — byte-identical [test "..."] section in both repos
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(extractSubsectionedTestSection(oursConfig)).toBe(
            extractSubsectionedTestSection(peerConfig),
          );

          // Assert — git reads tsgit's written file back to the expected value
          const getKey = `test.${subsection}.v`;
          const readback = runGit(['-C', pair.ours, 'config', '--local', '--get', getKey]);
          expect(readback).toBe('v\n');
        },
      );
    });
  });

  // Hand-written configs for read parity: each has a single subsectioned
  // [test "..."] header followed by `k = v`. The subsection names exercise
  // different decode paths: \t → t (no named escapes), \" → ", literal ].
  const SUBSECTION_READ_MATRIX: ReadonlyArray<{
    label: string;
    // Raw bytes for the header line (placed in the config file as-is)
    headerLine: string;
    // The subsection as decoded by git (used as the middle segment of the key)
    decodedSubsection: string;
  }> = [
    {
      label: 'backslash-t decoded to t (no named escapes)',
      headerLine: '[test "a\\tb"]',
      decodedSubsection: 'atb',
    },
    {
      label: 'escaped double-quote decoded to "',
      headerLine: '[test "a\\"b"]',
      decodedSubsection: 'a"b',
    },
    {
      label: 'literal bracket inside quotes',
      headerLine: '[test "a]b"]',
      decodedSubsection: 'a]b',
    },
  ];

  describe('Given a hand-written config with an exotic subsection header', () => {
    describe('When both tsgit and git read each key', () => {
      it.each(SUBSECTION_READ_MATRIX)(
        'Then getConfigValue matches git config --get for subsection "$label"',
        async ({ headerLine, decodedSubsection }) => {
          // Arrange — place the config with the exotic header in ours
          const configContent = `[core]\n\trepositoryformatversion = 0\n${headerLine}\n\tk = v\n`;
          await writeFile(path.join(pair.ours, '.git', 'config'), configContent, 'utf8');
          const getKey = `test.${decodedSubsection}.k`;

          // Act — canonical git
          const gitResult = tryRunGit(['-C', pair.ours, 'config', '--local', '--get', getKey]);
          expect(gitResult.ok, `git rejected key ${getKey}: ${gitResult.stderr}`).toBe(true);
          const gitValue = gitResult.stdout.endsWith('\n')
            ? gitResult.stdout.slice(0, -1)
            : gitResult.stdout;

          // Act — tsgit (fresh context to bypass cache)
          const ctx = createNodeContext({ workDir: pair.ours });
          const result = await getConfigValue({ ctx, key: getKey, scope: 'local' });

          // Assert
          expect(result.value, `tsgit value for ${getKey}`).toBe(gitValue);
        },
      );
    });
  });

  // Malformed header forms that git refuses on read with "bad config line N".
  // Each config is: line 1 = [core], line 2 = \trepositoryformatversion = 0,
  // line 3 = <malformed header> — so the expected line number is always 3.
  const MALFORMED_HEADER_READ_MATRIX: ReadonlyArray<{
    label: string;
    configContent: string;
  }> = [
    {
      label: '[s "a" x] — trailing garbage after closing quote',
      configContent: '[core]\n\trepositoryformatversion = 0\n[s "a" x]\n\tk = v\n',
    },
    {
      label: '[s "a" ] — space before closing bracket',
      configContent: '[core]\n\trepositoryformatversion = 0\n[s "a" ]\n\tk = v\n',
    },
    {
      label: '[s"a"] — no space before opening quote',
      configContent: '[core]\n\trepositoryformatversion = 0\n[s"a"]\n\tk = v\n',
    },
    {
      label: '[s "a — unclosed quote',
      configContent: '[core]\n\trepositoryformatversion = 0\n[s "a\n\tk = v\n',
    },
    {
      label: '[s "ab\\ — backslash at end of line',
      configContent: '[core]\n\trepositoryformatversion = 0\n[s "ab\\\n\tk = v\n',
    },
  ];

  describe('Given a config file with a malformed subsection header', () => {
    describe('When git and tsgit parse the file', () => {
      it.each(MALFORMED_HEADER_READ_MATRIX)(
        'Then both refuse with the same physical line number for "$label"',
        async ({ configContent }) => {
          // Arrange — place the malformed config in ours
          await writeFile(path.join(pair.ours, '.git', 'config'), configContent, 'utf8');

          // Act — canonical git
          const gitResult = tryRunGit(['-C', pair.ours, 'config', '--local', '--get', 'test.v']);

          // Assert — git exits non-zero with bad config line N
          expect(gitResult.ok).toBe(false);
          const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
          expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
          const gitLine = Number((lineMatch as RegExpExecArray)[1]);

          // Act — tsgit (fresh context to bypass cache)
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            await readConfig(ctx);
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
            else throw err;
          }

          // Assert — tsgit throws CONFIG_PARSE_ERROR with the same line number
          expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_PARSE_ERROR');
          if (data.code === 'CONFIG_PARSE_ERROR') {
            expect(data.line).toBe(gitLine);
          }
        },
      );
    });
  });

  // Write-refusal parity: git config --file (not --local) is used because the
  // --local path reads all config layers and surfaces "bad config line N" before
  // the write machinery runs; --file on a standalone config file hits git's
  // "invalid section name '<partial>'" write refusal directly (exit 3).
  const WRITE_REFUSAL_BAD_HEADER_MATRIX: ReadonlyArray<{
    label: string;
    configContent: string;
    // The partial section name git reports in "invalid section name '<partial>'"
    expectedPartial: string;
  }> = [
    {
      label: '[s "a" x] — trailing garbage',
      configContent: '[s "a" x]\n\tk = val\n',
      expectedPartial: 's.a',
    },
    {
      label: '[s "a] — unclosed quote',
      configContent: '[s "a]\n\tk = val\n',
      expectedPartial: 's.a]',
    },
  ];

  describe('Given a standalone config file with a malformed subsection header', () => {
    describe('When git config --file and tsgit setConfigEntry try to write', () => {
      it.each(WRITE_REFUSAL_BAD_HEADER_MATRIX)(
        'Then both refuse with the same partial section name for "$label"',
        async ({ configContent, expectedPartial }) => {
          // Arrange — write the malformed config into ours .git/config
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, configContent, 'utf8');

          // Act — canonical git via --file (avoids --local stack-parse masking)
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, 'x.y', 'z']);

          // Assert — git exits non-zero with "invalid section name '<partial>'"
          expect(gitResult.ok).toBe(false);
          const partialMatch = /invalid section name '([^']+)'/i.exec(gitResult.stderr);
          expect(
            partialMatch,
            `expected 'invalid section name ...' in: ${gitResult.stderr}`,
          ).not.toBeNull();
          const gitPartial = (partialMatch as RegExpExecArray)[1];
          expect(gitPartial).toBe(expectedPartial);

          // Act — tsgit (fresh context); place same config bytes into ours
          await writeFile(oursConfigPath, configContent, 'utf8');
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            await setConfigEntry({ ctx, key: 'x.y', value: 'z' });
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
            else throw err;
          }

          // Assert — tsgit throws CONFIG_INVALID_FILE with matching sectionName
          expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_INVALID_FILE');
          if (data.code === 'CONFIG_INVALID_FILE') {
            expect(data.sectionName).toBe(gitPartial);
          }
        },
      );

      it('Then both refuse with the same line number when the file has a bad value', async () => {
        // Arrange — bad value line: line 1 = [core], line 2 = \tv = a\xb (unknown escape)
        const configContent = '[core]\n\tv = a\\xb\n';
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(oursConfigPath, configContent, 'utf8');

        // Act — canonical git via --file
        const gitResult = tryRunGit(['config', '--file', oursConfigPath, 'x.y', 'z']);

        // Assert — git exits non-zero with bad config line N
        expect(gitResult.ok).toBe(false);
        const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
        expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
        const gitLine = Number((lineMatch as RegExpExecArray)[1]);

        // Act — tsgit (fresh context; same config bytes)
        await writeFile(oursConfigPath, configContent, 'utf8');
        const ctx = createNodeContext({ workDir: pair.ours });
        let tsgitError: TsgitError | undefined;
        try {
          await setConfigEntry({ ctx, key: 'x.y', value: 'z' });
        } catch (err) {
          if (err instanceof TsgitError) tsgitError = err;
          else throw err;
        }

        // Assert — tsgit throws CONFIG_PARSE_ERROR with the same line number
        expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
        const data = (tsgitError as TsgitError).data;
        expect(data.code).toBe('CONFIG_PARSE_ERROR');
        if (data.code === 'CONFIG_PARSE_ERROR') {
          expect(data.line).toBe(gitLine);
        }
      });
    });
  });

  describe('Given a config file with a malformed header plus a well-formed section', () => {
    // The starting bytes: a malformed [s "a" x] block and a well-formed [t "x"] block.
    // git config --file is used because git config --local reads all config layers and
    // hits "bad config line N" before the rename machinery can run.
    const startingConfigBytes = '[s "a" x]\n\tw = bad\n[t "x"]\n\tq = 1\n';

    describe('When git config --file and tsgit renameConfigSection rename t.x to t.y', () => {
      it('Then both succeed and produce byte-identical configs', async () => {
        // Arrange — write the same starting bytes into both repos
        const { peerConfigPath } = await seedTwinConfigs(pair, startingConfigBytes);

        // Act — canonical git (--file is lenient on malformed headers; --local is not)
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          't.x',
          't.y',
        ]);
        expect(gitResult.ok, `git rename-section failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit (writes ours config)
        const ctx = createNodeContext({ workDir: pair.ours });
        await renameConfigSection({ ctx, oldName: 't.x', newName: 't.y' });

        // Assert — byte-identical resulting configs
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      });

      it('Then both refuse when the rename source is the malformed section', async () => {
        // Arrange — write starting bytes (malformed [s "a" x] is the rename source)
        const { peerConfigPath } = await seedTwinConfigs(pair, startingConfigBytes);

        // Act — canonical git: s.a is a malformed section → no such section
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          's.a',
          's.b',
        ]);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toMatch(/no such section/i);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        let tsgitError: TsgitError | undefined;
        try {
          await renameConfigSection({ ctx, oldName: 's.a', newName: 's.b' });
        } catch (err) {
          if (err instanceof TsgitError) tsgitError = err;
          else throw err;
        }

        // Assert — tsgit throws CONFIG_SECTION_NOT_FOUND
        expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
        const data = (tsgitError as TsgitError).data;
        expect(data.code).toBe('CONFIG_SECTION_NOT_FOUND');
      });
    });
  });

  describe('Given a config with an existing escaped subsection header [test "a\\"b"]', () => {
    describe('When tsgit and git each set a second key under that subsection', () => {
      it('Then both land in the existing section (single header, no duplicate)', async () => {
        // Arrange — hand-write the same starting bytes into both repos
        // The subsection `a"b` is stored as `[test "a\"b"]` on disk.
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[test "a\\"b"]\n\tk = v\n';
        await seedTwinConfigs(pair, startingBytes);

        // Act — tsgit sets k2 = v2 under subsection a"b (explicit split to avoid
        // parseConfigKey handling of " in the key string)
        const ctx = createNodeContext({ workDir: pair.ours });
        await updateConfigEntries(ctx, [
          { section: 'test', subsection: 'a"b', key: 'k2', value: 'v2' },
        ]);

        // Act — canonical git sets the same key in peer
        runGit(['-C', pair.peer, 'config', '--local', 'test.a"b.k2', 'v2']);

        // Assert — single [test "a\"b"] header in each repo (no duplicate introduced)
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        const oursHeaders = oursConfig.match(/\[test "a\\"b"\]/g) ?? [];
        expect(oursHeaders).toHaveLength(1);
        const peerHeaders = peerConfig.match(/\[test "a\\"b"\]/g) ?? [];
        expect(peerHeaders).toHaveLength(1);

        // Assert — git reads both keys from tsgit's file
        const k1Readback = runGit(['-C', pair.ours, 'config', '--local', '--get', 'test.a"b.k']);
        const k2Readback = runGit(['-C', pair.ours, 'config', '--local', '--get', 'test.a"b.k2']);
        expect(k1Readback).toBe('v\n');
        expect(k2Readback).toBe('v2\n');
      });
    });
  });

  /**
   * Extract the text that starts at the first `[a]` section header.
   * Used by valueless write-parity tests to ignore differing preambles
   * while still comparing section bytes exactly.
   */
  const extractASection = (content: string): string => {
    const idx = content.indexOf('[a]');
    if (idx === -1) return '';
    return content.slice(idx);
  };

  // Refusal parity matrix: each bad line placed at physical line 2 inside [a].
  // git exits 128 with "bad config line 2 in file ..."; tsgit throws CONFIG_PARSE_ERROR
  // with data.line === 2.
  const VALUELESS_REFUSAL_MATRIX: ReadonlyArray<{ label: string; badLine: string }> = [
    { label: 'key ; c — inline comment after valueless key', badLine: 'key ; c' },
    { label: 'key # c — hash comment after valueless key', badLine: 'key # c' },
    { label: 'bad!key — exclamation in key name', badLine: 'bad!key' },
    { label: '9key — key starting with digit', badLine: '9key' },
    { label: 'under_score — underscore in key name', badLine: 'under_score' },
  ];

  describe('Given a config file with a valueless key (no `=` line)', () => {
    describe('When tsgit and git read --list', () => {
      it('Then the reconstructed --list stdout matches git byte-for-byte', async () => {
        // Arrange — write the fixture into ours .git/config
        // Line 1: [a], line 2: \tkey, line 3: \tempty =, line 4: \tother = v
        const configContent = '[a]\n\tkey\n\tempty =\n\tother = v\n';
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(oursConfigPath, configContent, 'utf8');

        // Act — canonical git --list (scoped to file, not --local, because the
        // preamble written by initBothRepos is not in our fixture)
        const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);
        expect(gitResult.ok, `git --list failed: ${gitResult.stderr}`).toBe(true);
        const gitStdout = gitResult.stdout;

        // Act — tsgit configList (local scope, fresh context)
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await configList(ctx, { scope: 'local' });

        // Reconstruct git's --list stdout from structured entries:
        //   value === null  → bare key line ("a.key\n")
        //   value === ''    → "a.key=\n"
        //   value           → "a.key=value\n"
        const reconstructed = result.entries
          .map((e) => (e.value === null ? `${e.key}\n` : `${e.key}=${e.value}\n`))
          .join('');

        // Assert — byte-identical reconstruction
        expect(reconstructed).toBe(gitStdout);
      }, 60_000);
    });
  });

  describe('Given a repo with `bare` as a valueless entry appended to [core]', () => {
    describe('When git and tsgit both evaluate core.bare', () => {
      it('Then git reports bare=true and tsgit returns value: null (null → true)', async () => {
        // Arrange — append a bare valueless line to ours [core] section
        // initBothRepos already wrote [core] with bare = false; we replace
        // the whole config with a minimal one that has bare as valueless.
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        const configContent =
          '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tlogallrefupdates = true\n\tbare\n';
        await writeFile(oursConfigPath, configContent, 'utf8');

        // Act — canonical git: rev-parse --is-bare-repository
        const gitResult = tryRunGit(['-C', pair.ours, 'rev-parse', '--is-bare-repository']);
        expect(gitResult.ok, `git rev-parse failed: ${gitResult.stderr}`).toBe(true);
        const gitBare = gitResult.stdout.trim();

        // Act — tsgit getConfigValue for core.bare
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await getConfigValue({ ctx, key: 'core.bare', scope: 'local' });

        // Assert — git sees bare=true
        expect(gitBare).toBe('true');

        // Assert — tsgit surfaces value: null (git's internal NULL); narrow the
        // discriminated union before accessing .value to satisfy the type checker
        expect(result.value, 'core.bare should be found').not.toBeUndefined();
        const found = result as { value: string | null };
        expect(found.value).toBeNull();

        // Assert — boolean reconstruction: null → true (agrees with git)
        const boolReconstruction = found.value === null || found.value.toLowerCase() === 'true';
        expect(boolReconstruction).toBe(true);
      }, 60_000);
    });
  });

  describe('Given a config file with a bad no-`=` line from the refusal matrix', () => {
    describe('When git and tsgit parse the file', () => {
      it.each(VALUELESS_REFUSAL_MATRIX)(
        'Then both refuse with data.line === 2 for "$label"',
        async ({ badLine }) => {
          // Arrange — [a] on line 1, bad line on line 2
          const configContent = `[a]\n\t${badLine}\n`;
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, configContent, 'utf8');

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);

          // Assert — git exits non-zero with bad config line 2
          expect(gitResult.ok).toBe(false);
          const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
          expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
          const gitLine = Number((lineMatch as RegExpExecArray)[1]);
          expect(gitLine).toBe(2);

          // Act — tsgit (fresh context to bypass cache)
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            await readConfig(ctx);
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
            else throw err;
          }

          // Assert — tsgit throws CONFIG_PARSE_ERROR with matching line number
          expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_PARSE_ERROR');
          if (data.code === 'CONFIG_PARSE_ERROR') {
            expect(data.line).toBe(gitLine);
          }
        },
        60_000,
      );
    });
  });

  describe('Given twin repos with a valueless entry `[a]\\n\\tkey\\n`', () => {
    describe('When git and tsgit each set a.key to "replaced"', () => {
      it('Then the resulting [a] section bytes are identical', async () => {
        // Arrange — same starting bytes in both repos
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git sets a.key via --file
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.key', 'replaced']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit configSet on ours
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.key', value: 'replaced', scope: 'local' });

        // Assert — byte-identical [a] section
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractASection(oursConfig)).toBe(extractASection(peerConfig));
      }, 60_000);
    });

    describe('When git and tsgit each unset a.key', () => {
      it('Then the resulting [a] section bytes are identical', async () => {
        // Arrange — same starting bytes in both repos (key + adjacent entry)
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey\n\tother = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git unsets a.key via --file
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git config --unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit configUnset on ours
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert — unset reports the valueless entry as removed with null previousValue
        expect(result.removed).toBe(true);
        if (result.removed) {
          expect(result.previousValue).toBeNull();
        }

        // Assert — byte-identical [a] section
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractASection(oursConfig)).toBe(extractASection(peerConfig));
      }, 60_000);
    });

    describe('When git and tsgit each rename subsection a.x to a.y', () => {
      it('Then the valueless body lines are preserved byte-for-byte in the renamed section', async () => {
        // Arrange — same starting bytes in both repos (subsectioned [a "x"] with
        // a valueless key; renaming to [a "y"] must preserve the body verbatim)
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a "x"]\n\tkey\n\tother = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git --rename-section a.x → a.y via --file
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          'a.x',
          'a.y',
        ]);
        expect(gitResult.ok, `git rename-section failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit configRenameSection (section.subsection format) on ours
        const ctx = createNodeContext({ workDir: pair.ours });
        await configRenameSectionCmd(ctx, { oldName: 'a.x', newName: 'a.y', scope: 'local' });

        // Assert — byte-identical content from the renamed [a "y"] section onward
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        const extractAYSection = (c: string): string => {
          const idx = c.indexOf('[a "y"]');
          return idx === -1 ? '' : c.slice(idx);
        };
        expect(extractAYSection(oursConfig)).toBe(extractAYSection(peerConfig));
      }, 60_000);
    });
  });

  describe('Given a config file with valueless and valued entries under [a]', () => {
    describe('When tsgit and git both run get-regexp against all keys', () => {
      it('Then the reconstructed --get-regexp stdout matches git byte-for-byte', async () => {
        // Arrange — write the fixture into ours .git/config
        const configContent = '[a]\n\tkey\n\tempty =\n\tother = v\n';
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(oursConfigPath, configContent, 'utf8');

        // Act — canonical git --get-regexp '.*' (scoped to file)
        const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--get-regexp', '.*']);
        expect(gitResult.ok, `git --get-regexp failed: ${gitResult.stderr}`).toBe(true);
        const gitStdout = gitResult.stdout;

        // Act — tsgit configGetRegexp (local scope, key-pattern matches all)
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await configGetRegexp(ctx, {
          keyPattern: /.*/,
          scope: 'local',
        });

        // Reconstruct git's --get-regexp stdout:
        //   value === null  → "key\n"         (bare, no space)
        //   value === ''    → "key \n"         (key + space + empty)
        //   value           → "key value\n"
        const reconstructed = result.entries
          .map((e) => (e.value === null ? `${e.key}\n` : `${e.key} ${e.value}\n`))
          .join('');

        // Assert — byte-identical reconstruction
        expect(reconstructed).toBe(gitStdout);
      }, 60_000);

      it('Then value-pattern ^$ matches both the valueless entry and the empty-string entry', async () => {
        // Arrange — write the fixture
        const configContent = '[a]\n\tkey\n\tempty =\n\tother = v\n';
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(oursConfigPath, configContent, 'utf8');

        // Act — canonical git --get-regexp '.*' '^$' (value-pattern)
        const gitResult = tryRunGit([
          'config',
          '--file',
          oursConfigPath,
          '--get-regexp',
          '.*',
          '^$',
        ]);
        expect(gitResult.ok, `git --get-regexp value-pattern failed: ${gitResult.stderr}`).toBe(
          true,
        );
        const gitMatched = gitResult.stdout
          .split('\n')
          .filter((l) => l.length > 0)
          .map((l) => l.split(' ')[0]);

        // Act — tsgit configGetRegexp with valuePattern /^$/
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await configGetRegexp(ctx, {
          keyPattern: /.*/,
          valuePattern: /^$/,
          scope: 'local',
        });
        const tsgitMatched = result.entries.map((e) => e.key);

        // Assert — same matched key set (order and count)
        expect(tsgitMatched).toEqual(gitMatched);
      }, 60_000);
    });
  });

  // ---------------------------------------------------------------------------
  // Same-line header + entry, orphan key, and `=`-grammar read/refusal parity
  // ---------------------------------------------------------------------------

  /** Reconstruct git's `--list` stdout from tsgit's structured entries. */
  const reconstructList = (entries: ReadonlyArray<{ key: string; value: string | null }>): string =>
    entries.map((e) => (e.value === null ? `${e.key}\n` : `${e.key}=${e.value}\n`)).join('');

  const SAME_LINE_READ_MATRIX: ReadonlyArray<{ label: string; bytes: string }> = [
    { label: 'B1a [a] key = v', bytes: '[a] key = v\n' },
    { label: 'B1b [a] key (valueless)', bytes: '[a] key\n' },
    { label: 'B1c [a]key=v', bytes: '[a]key=v\n' },
    { label: 'B1g [a "s"] key = v', bytes: '[a "s"] key = v\n' },
    { label: 'B1l [a] key= (empty)', bytes: '[a] key=\n' },
    { label: 'B1m same-line then following entry', bytes: '[a] key = v\n\tk2 = v2\n' },
  ];

  describe('Given a config file with a header and an entry on the same physical line', () => {
    describe('When tsgit and git read --list', () => {
      it.each(SAME_LINE_READ_MATRIX)(
        'Then the reconstructed --list matches git byte-for-byte for "$label"',
        async ({ bytes }) => {
          // Arrange
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, bytes, 'utf8');

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);
          expect(gitResult.ok, `git --list failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit configList
          const ctx = createNodeContext({ workDir: pair.ours });
          const result = await configList(ctx, { scope: 'local' });

          // Assert — byte-identical reconstruction
          expect(reconstructList(result.entries)).toBe(gitResult.stdout);
        },
        60_000,
      );
    });
  });

  describe('Given a config file with an orphan (sectionless) key', () => {
    describe('When tsgit and git read --list', () => {
      it.each([
        { label: 'B2a orphan = v', bytes: 'orphan = v\n' },
        { label: 'B2b orphan (valueless)', bytes: 'orphan\n' },
      ])(
        'Then git lists the bare key and tsgit reconstructs it identically for "$label"',
        async ({ bytes }) => {
          // Arrange
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, bytes, 'utf8');

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);
          expect(gitResult.ok, `git --list failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit configList
          const ctx = createNodeContext({ workDir: pair.ours });
          const result = await configList(ctx, { scope: 'local' });

          // Assert — byte-identical (bare key, no dot)
          expect(reconstructList(result.entries)).toBe(gitResult.stdout);
        },
        60_000,
      );
    });

    describe('When git and tsgit try to address the orphan key directly', () => {
      it('Then git --get refuses with "key does not contain a section" and tsgit refuses CONFIG_KEY_INVALID', async () => {
        // Arrange
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(oursConfigPath, 'orphan = v\n', 'utf8');

        // Act — canonical git --get orphan (exit 1)
        const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--get', 'orphan']);

        // Assert — git refuses with the section-less message
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toContain('key does not contain a section');

        // Act + Assert — tsgit parseConfigKey refuses the dotless key
        let tsgitError: TsgitError | undefined;
        try {
          parseConfigKey('orphan');
        } catch (err) {
          if (err instanceof TsgitError) tsgitError = err;
          else throw err;
        }
        expect(tsgitError, 'expected tsgit to refuse the orphan key').not.toBeUndefined();
        const data = (tsgitError as TsgitError).data;
        expect(data.code).toBe('CONFIG_KEY_INVALID');
        if (data.code === 'CONFIG_KEY_INVALID') {
          expect(data.reason).toBe('missing-name');
        }
      }, 60_000);
    });
  });

  // Each refusal fixture pins the 1-based line both tools report.
  const SAME_LINE_REFUSAL_MATRIX: ReadonlyArray<{ label: string; bytes: string; line: number }> = [
    { label: 'B1h [a] bad!key = v', bytes: '[a] bad!key = v\n', line: 1 },
    { label: 'B1r [a] foo bar = v', bytes: '[a] foo bar = v\n', line: 1 },
    { label: 'B1s [a] foo.dot = v', bytes: '[a] foo.dot = v\n', line: 1 },
    { label: 'B2d bad!orphan = v', bytes: 'bad!orphan = v\n', line: 1 },
    { label: 'B2e 9orphan = v', bytes: '9orphan = v\n', line: 1 },
    { label: 'B3a bad!key', bytes: '[a]\n\tbad!key = v\n', line: 2 },
    { label: 'B3c under_score', bytes: '[a]\n\tunder_score = v\n', line: 2 },
    { label: 'B3d 9key', bytes: '[a]\n\t9key = v\n', line: 2 },
    { label: 'B3e -key', bytes: '[a]\n\t-key = v\n', line: 2 },
    { label: 'B3f key.dot', bytes: '[a]\n\tkey.dot = v\n', line: 2 },
    { label: 'B3g key@at', bytes: '[a]\n\tkey@at = v\n', line: 2 },
    { label: 'B3j key x', bytes: '[a]\n\tkey x = v\n', line: 2 },
  ];

  describe('Given a config file with a bad `=`-path key', () => {
    describe('When git and tsgit parse the file', () => {
      it.each(SAME_LINE_REFUSAL_MATRIX)(
        'Then both refuse on the same 1-based line for "$label"',
        async ({ bytes, line }) => {
          // Arrange
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, bytes, 'utf8');

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);

          // Assert — git refuses with bad config line N
          expect(gitResult.ok).toBe(false);
          const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
          expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
          expect(Number((lineMatch as RegExpExecArray)[1])).toBe(line);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            await readConfig(ctx);
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
            else throw err;
          }

          // Assert — tsgit refuses on the same line
          expect(tsgitError, 'expected tsgit to throw').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_PARSE_ERROR');
          if (data.code === 'CONFIG_PARSE_ERROR') {
            expect(data.line).toBe(line);
          }
        },
        60_000,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Multi-line surgery interop twins — span-aware set/unset/add byte parity
  // ---------------------------------------------------------------------------

  /**
   * Extract text from the first `[a]` header onward, used by the multi-line
   * surgery interop twins to skip differing preambles while comparing exactly.
   */
  const extractFromA = (content: string): string => {
    const idx = content.indexOf('[a]');
    if (idx === -1) throw new Error('marker [a] not found in config content');
    return content.slice(idx);
  };

  /**
   * Extract text from the first `[remote "o"]` header onward.
   */
  const extractRemoteO = (content: string): string => {
    const idx = content.indexOf('[remote "o"]');
    if (idx === -1) throw new Error('marker [remote "o"] not found in config content');
    return content.slice(idx);
  };

  /** Twin `.git/config` paths for a peer pair. */
  const twinConfigPaths = (p: PeerPair): { oursConfigPath: string; peerConfigPath: string } => ({
    oursConfigPath: path.join(p.ours, '.git', 'config'),
    peerConfigPath: path.join(p.peer, '.git', 'config'),
  });

  /** Seed both twin configs with the same starting bytes; returns the paths. */
  const seedTwinConfigs = async (
    p: PeerPair,
    bytes: string,
  ): Promise<{ oursConfigPath: string; peerConfigPath: string }> => {
    const paths = twinConfigPaths(p);
    await writeFile(paths.oursConfigPath, bytes, 'utf8');
    await writeFile(paths.peerConfigPath, bytes, 'utf8');
    return paths;
  };

  /** Read back both twin configs for byte comparison. */
  const readTwinConfigs = async (
    p: PeerPair,
  ): Promise<{ oursConfig: string; peerConfig: string }> => {
    const { oursConfigPath, peerConfigPath } = twinConfigPaths(p);
    return {
      oursConfig: await readFile(oursConfigPath, 'utf8'),
      peerConfig: await readFile(peerConfigPath, 'utf8'),
    };
  };

  describe('Given twin repos with a multi-line entry `[a]\\n\\tkey = one\\\\\\n   two\\n\\tother = x\\n`', () => {
    describe('When git and tsgit each set a.key to "newval" (row A)', () => {
      it('Then the [a] section bytes are identical — replace removes the full span', async () => {
        // Arrange — row A: set replaces all physical lines of the spanned entry
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\\\n   two\n\tother = x\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.key', 'newval']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.key', value: 'newval', scope: 'local' });

        // Assert — byte-identical [a]-onward content
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });

    describe('When git and tsgit each unset a.key (row B)', () => {
      it('Then the [a] section bytes are identical — unset removes the whole span', async () => {
        // Arrange — row B: unset removes all physical lines of the continuation span
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\\\n   two\n\tother = x\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with multiple multi-line and single-line key occurrences (row F)', () => {
    describe('When git and tsgit each unset-all a.key', () => {
      it("Then the [a] section bytes are identical — every occurrence's full span is removed", async () => {
        // Arrange — row F: unset-all removes every occurrence, single- and multi-line
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n' +
          '[a]\n\tkey = one\\\n   two\n\tmid = m\n\tkey = three\n\tkey = four\\\n   five\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset-all', 'a.key']);
        expect(gitResult.ok, `git --unset-all failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnsetAll(ctx, { key: 'a.key', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with `[remote "o"]` having url, fetch, push (row J)', () => {
    describe('When git and tsgit each append remote.o.fetch = B', () => {
      it('Then the [remote "o"] section bytes are identical — appended entry lands at the end of the section', async () => {
        // Arrange — row J: --add places the new entry at the end of the section
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[remote "o"]\n\turl = u\n\tfetch = A\n\tpush = p\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--add',
          'remote.o.fetch',
          'B',
        ]);
        expect(gitResult.ok, `git --add failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit via updateConfigOperations appendEntry op
        const ctx = createNodeContext({ workDir: pair.ours });
        const ops: ReadonlyArray<ConfigOperation> = [
          { kind: 'appendEntry', section: 'remote', subsection: 'o', key: 'fetch', value: 'B' },
        ];
        await updateConfigOperations(ctx, ops);

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractRemoteO(oursConfig)).toBe(extractRemoteO(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with `[remote "o"]` having a multi-line fetch entry', () => {
    describe('When git and tsgit each append remote.o.fetch = B', () => {
      it('Then the [remote "o"] section bytes are identical — appended entry lands after the multi-line tail', async () => {
        // Arrange — row J2: append after a multi-line entry
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[remote "o"]\n\tfetch = A\\\n   tail\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--add',
          'remote.o.fetch',
          'B',
        ]);
        expect(gitResult.ok, `git --add failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        const ops: ReadonlyArray<ConfigOperation> = [
          { kind: 'appendEntry', section: 'remote', subsection: 'o', key: 'fetch', value: 'B' },
        ];
        await updateConfigOperations(ctx, ops);

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractRemoteO(oursConfig)).toBe(extractRemoteO(peerConfig));
      }, 60_000);
    });
  });

  // ---------------------------------------------------------------------------
  // Same-line header+entry surgery interop twins — split/prune byte parity
  // ---------------------------------------------------------------------------

  const PREAMBLE = '[core]\n\trepositoryformatversion = 0\n';

  const SAME_LINE_SET_MATRIX: ReadonlyArray<{
    label: string;
    body: string;
    key: string;
    value: string;
  }> = [
    {
      label: 'replace same-line key splits the header',
      body: '[a] key = v\n',
      key: 'a.key',
      value: 'x2',
    },
    {
      label: 'replace valueless same-line key splits the header',
      body: '[a] key\n',
      key: 'a.key',
      value: 'x2',
    },
    {
      label: 'new key keeps the same-line head verbatim',
      body: '[a] key = v\n',
      key: 'a.other',
      value: 'y',
    },
    {
      label: 'replace same-line key, body survives',
      body: '[a] key = v\n\tk2 = w\n',
      key: 'a.key',
      value: 'x2',
    },
  ];

  describe('Given twin repos with a same-line header+entry block', () => {
    describe.each(SAME_LINE_SET_MATRIX)(
      'When git and tsgit each set "$key" ($label)',
      ({ body, key, value }) => {
        it('Then the [a]-onward section bytes are identical', async () => {
          // Arrange — identical seed bytes in both repos
          const { peerConfigPath } = await seedTwinConfigs(pair, PREAMBLE + body);

          // Act — canonical git set via --file
          const gitResult = tryRunGit(['config', '--file', peerConfigPath, key, value]);
          expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit configSet on ours
          const ctx = createNodeContext({ workDir: pair.ours });
          await configSet(ctx, { key, value, scope: 'local' });

          // Assert — byte-identical [a]-onward content
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
        }, 60_000);
      },
    );
  });

  const SAME_LINE_UNSET_MATRIX: ReadonlyArray<{ label: string; body: string; key: string }> = [
    {
      label: 'unset the only same-line key prunes the block',
      body: '[a] key = v\n',
      key: 'a.key',
    },
    {
      label: 'unset the only valueless same-line key prunes the block',
      body: '[a] key\n',
      key: 'a.key',
    },
    {
      label: 'unset a non-matching key keeps the same-line head verbatim',
      body: '[a] key = v\n\tk2 = w\n',
      key: 'a.k2',
    },
    {
      label: 'W7c unset same-line key, comment survives, head splits',
      body: '[a] key = v\n\t# keep\n',
      key: 'a.key',
    },
    {
      label: 'W7d unset same-line key, body entry survives, head splits',
      body: '[a] key = v\n\tk2 = w\n',
      key: 'a.key',
    },
  ];

  // Unsetting may prune `[a]` entirely, so the comparator returns `''`
  // when the marker is absent instead of throwing like `extractFromA`.
  const sliceFromA = (content: string): string => {
    const idx = content.indexOf('[a]');
    return idx === -1 ? '' : content.slice(idx);
  };

  describe('Given twin repos with a same-line header+entry block to unset', () => {
    describe.each(SAME_LINE_UNSET_MATRIX)(
      'When git and tsgit each unset "$key" ($label)',
      ({ body, key }) => {
        it('Then the [a]-onward section bytes are identical', async () => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, PREAMBLE + body);

          // Act — canonical git --unset via --file
          const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', key]);
          expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit configUnset on ours
          const ctx = createNodeContext({ workDir: pair.ours });
          await configUnset(ctx, { key, scope: 'local' });

          // Assert
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(sliceFromA(oursConfig)).toBe(sliceFromA(peerConfig));
        }, 60_000);
      },
    );
  });

  describe('Given twin repos with two same-line [a] blocks of the same key', () => {
    describe('When git and tsgit each unset-all a.key', () => {
      it('Then both repos collapse to an empty config (every block pruned)', async () => {
        // Arrange — every same-line occurrence and its block is removed
        const { peerConfigPath } = await seedTwinConfigs(
          pair,
          `${PREAMBLE}[a] key = 1\n[a] key = 2\n`,
        );

        // Act — canonical git --unset-all via --file
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset-all', 'a.key']);
        expect(gitResult.ok, `git --unset-all failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit configUnsetAll on ours
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnsetAll(ctx, { key: 'a.key', scope: 'local' });

        // Assert — both [a]-onward views are empty (every block gone)
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(sliceFromA(oursConfig)).toBe(sliceFromA(peerConfig));
        expect(sliceFromA(oursConfig)).toBe('');
      }, 60_000);
    });
  });

  describe('Given twin repos where [a] has one entry followed by [b]', () => {
    describe('When git and tsgit each set a.other to "val"', () => {
      it('Then the [a] section bytes are identical — new key is inserted at the end of the section, not after the header', async () => {
        // Arrange — row I1: new key lands after the last entry, not right after the header
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\n[b]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.other', 'val']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.other', value: 'val', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos where [a] has an entry then a blank then a comment then [b]', () => {
    describe('When git and tsgit each set a.other to "val"', () => {
      it('Then the [a] section bytes are identical — new key is inserted after the last entry, before trailing blank/comment', async () => {
        // Arrange — row I2: insertion after the last entry token, before trailing blank+comment
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\n\n# trailing comment\n[b]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.other', 'val']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.other', value: 'val', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with two [a] blocks and new key targeting [a] (last-empty-block)', () => {
    describe('When git and tsgit each set a.new to "val"', () => {
      it('Then the [a] section bytes are identical — new key lands in the last matching block', async () => {
        // Arrange — row I4: the last matching block (empty) receives the new key;
        // also pins the composed corner: last block empty while an earlier one has entries.
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tk1 = x\n[b]\n\tk = v\n[a]\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.new', 'val']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.new', value: 'val', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos where [a] has a multi-line entry and unset removes the only entry (row D)', () => {
    describe('When git and tsgit each unset a.key', () => {
      it('Then the [a] block is removed entirely — empty-block pruning applies', async () => {
        // Arrange — row D: removing the only entry prunes the section header too
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\\\n   two\n[b]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert — full file byte compare (preamble is identical, [a] block gone)
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos where [a] has a comment then a multi-line entry', () => {
    describe('When git and tsgit each unset a.key', () => {
      it('Then the comment keeps the header — only the entry span is removed', async () => {
        // Arrange — row D4: a comment in the block keeps the header (and the comment)
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\t# keep me\n\tkey = one\\\n   two\n[b]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos where [a] has key, blank, and a comment before [b]', () => {
    describe('When git and tsgit each unset a.key', () => {
      it('Then the comment keeps the header, blank, and comment — only the entry span is removed', async () => {
        // Arrange — row D8: comment present → header, blank, and comment all kept
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\n\n# c\n[b]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos with [a] whose continuation tail looks like a key (row K)', () => {
    describe('When git and tsgit each set a.url to "NEW"', () => {
      it('Then the [a] section bytes are identical — the lookalike tail is never matched', async () => {
        // Arrange — row K: `note = first\` continues to `url = fake` on the next
        // line; the real `url = real` entry follows. Set must target the real entry.
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tnote = first\\\n\turl = fake\n\turl = real\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.url', 'NEW']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.url', value: 'NEW', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with [a] whose continuation tail looks like a section header (row L)', () => {
    describe('When git and tsgit each set a.key to "NEW"', () => {
      it('Then the [a] section bytes are identical — the lookalike header tail does not end the section on the set path', async () => {
        // Arrange — row L: `note = v\` continues to `[x]` on the next line; the
        // section continues past it and `key = old` is the real entry.
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tnote = v\\\n[x]\n\tkey = old\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.key', 'NEW']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.key', value: 'NEW', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with a sole [a] entry (no trailing LF) and a missing-EOF-newline corner', () => {
    describe('When git and tsgit each set a.other to "val"', () => {
      it('Then the resulting bytes are identical — git adds the missing trailing newline and then the new entry', async () => {
        // Arrange — S2 corner: the file has no trailing LF; git repairs it when
        // inserting a new entry. tsgit's `idx === lines.length` branch does the same.
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[a]\n\tk = v';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.other', 'val']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.other', value: 'val', scope: 'local' });

        // Assert — full file byte compare
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos whose last entry sits at EOF without a trailing newline', () => {
    describe('When git and tsgit each replace that entry', () => {
      it('Then the resulting bytes are identical — the rewritten entry is newline-terminated', async () => {
        // Arrange — the replaced span reaches EOF of a no-final-LF file
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[a]\n\tk = old';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'a.k', 'new']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'a.k', value: 'new', scope: 'local' });

        // Assert — full file byte compare
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos whose trailing [a] block ends a file without a final newline', () => {
    describe('When git and tsgit each unset the only a.key entry', () => {
      it('Then the resulting bytes are identical — the kept prefix stays newline-terminated', async () => {
        // Arrange — pruning the trailing block must keep the newline that
        // followed the last kept line
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git config unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert — full file byte compare
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos where a sole [a] section is removed after unsetting its only key', () => {
    describe('When git and tsgit each unset a.key', () => {
      it('Then the [a] block vanishes entirely — empty-section pruning in situ', async () => {
        // Arrange — sole-section variant: starting bytes include [core] preamble
        // plus [a] with one entry. Unsetting a.key must leave an empty file for [a].
        const startingBytes = '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', 'a.key']);
        expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnset(ctx, { key: 'a.key', scope: 'local' });

        // Assert — [a] block is gone in both
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
        expect(oursConfig).not.toContain('[a]');
      }, 60_000);
    });
  });

  describe('Given twin repos where git remote add writes url then fetch', () => {
    describe('When git and tsgit each add a remote named "o"', () => {
      it('Then the [remote "o"] section bytes are identical — url appears before fetch', async () => {
        // Arrange & Act — canonical git: remote add flow writes url then fetch
        // refspec; tsgit must emit the same order (pins the end-of-section
        // insertion fix). Both repos already have a clean [core] preamble from
        // initBothRepos.
        const gitResult = tryRunGit(['-C', pair.peer, 'remote', 'add', 'o', 'https://e.com/r.git']);
        expect(gitResult.ok, `git remote add failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await remoteAdd(ctx, { name: 'o', url: 'https://e.com/r.git' });

        // Assert — byte-identical [remote "o"] section
        const oursConfig = await readFile(path.join(pair.ours, '.git', 'config'), 'utf8');
        const peerConfig = await readFile(path.join(pair.peer, '.git', 'config'), 'utf8');
        expect(extractRemoteO(oursConfig)).toBe(extractRemoteO(peerConfig));
      }, 60_000);
    });
  });

  // ---------------------------------------------------------------------------
  // Rename/remove-section span-unawareness (N1/N2/N3) — both tools "corrupt" identically
  // ---------------------------------------------------------------------------

  describe('Given twin repos with a lookalike-tail followed by a real [b "s"] block', () => {
    describe('When git and tsgit each rename-section b.s to b.t', () => {
      it('Then the full-file bytes are identical — the lookalike tail is renamed too (span-unaware, intended)', async () => {
        // Arrange — row N1: `[a]` has `key = one\` then `[b "s"]` (lookalike tail).
        // Both git and tsgit rename the lookalike tail alongside the real header.
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\\\n[b "s"]\n[b "s"]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          'b.s',
          'b.t',
        ]);
        expect(gitResult.ok, `git --rename-section failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit configRenameSection
        const ctx = createNodeContext({ workDir: pair.ours });
        await configRenameSectionCmd(ctx, { oldName: 'b.s', newName: 'b.t', scope: 'local' });

        // Assert — byte-identical content from first [a] header onward
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(extractFromA(oursConfig)).toBe(extractFromA(peerConfig));
      }, 60_000);
    });
  });

  describe('Given twin repos with [a "s"] having a plain continuation body tail', () => {
    describe('When git and tsgit each rename-section a.s to a.t', () => {
      it('Then the full-file bytes are identical — body tails pass through verbatim', async () => {
        // Arrange — row N2: the continuation tail `   two` does not look like a
        // section header so it passes through rename unchanged (span-unaware, faithful).
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a "s"]\n\tkey = one\\\n   two\n[b]\n\tk = v\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          'a.s',
          'a.t',
        ]);
        expect(gitResult.ok, `git --rename-section failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configRenameSectionCmd(ctx, { oldName: 'a.s', newName: 'a.t', scope: 'local' });

        // Assert — full file compare (preamble identical, only the header changes)
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given twin repos with [a] having a lookalike-tail followed by two [b "s"] blocks', () => {
    describe('When git and tsgit each remove-section b.s', () => {
      it('Then the full-file bytes are identical — both lookalike tail and real blocks are removed (span-unaware, intended)', async () => {
        // Arrange — row N3: removing b.s hits the lookalike tail plus both real blocks,
        // corrupting a.key's value. Replicating this byte-for-byte is intended.
        const startingBytes =
          '[core]\n\trepositoryformatversion = 0\n[a]\n\tkey = one\\\n[b "s"]\n\tinside = t\n[b "s"]\n\tk = v\n[d]\n\te = f\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, startingBytes);

        // Act — canonical git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--remove-section',
          'b.s',
        ]);
        expect(gitResult.ok, `git --remove-section failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit configRemoveSection
        const ctx = createNodeContext({ workDir: pair.ours });
        await configRemoveSection(ctx, { name: 'b.s', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  // ---------------------------------------------------------------------------
  // Subsection identity interop — [s] vs [s ""] are distinct
  // ---------------------------------------------------------------------------

  // Fixtures (verbatim from the pinned bytes table); both twins are seeded
  // with identical bytes, so whole-file equality is the strongest comparison.
  const BOTH_CONF = '[core]\n\trepositoryformatversion = 0\n[s]\n\tk = a\n[s ""]\n\tk = b\n';
  const REV_CONF = '[core]\n\trepositoryformatversion = 0\n[s ""]\n\tk = b\n[s]\n\tk = a\n';
  const EMPTY_ONLY_CONF = '[core]\n\trepositoryformatversion = 0\n[s ""]\n\tk = b\n';
  const PLAIN_ONLY_CONF = '[core]\n\trepositoryformatversion = 0\n[s]\n\tk = a\n';

  const SET_SUBSECTION_TARGET_MATRIX: ReadonlyArray<{
    label: string;
    conf: string;
    key: string;
  }> = [
    { label: 'both.conf s.k (target = plain)', conf: BOTH_CONF, key: 's.k' },
    { label: 'both.conf s..k (target = empty subsection)', conf: BOTH_CONF, key: 's..k' },
    { label: 'rev.conf s.k (target = plain)', conf: REV_CONF, key: 's.k' },
    { label: 'rev.conf s..k (target = empty subsection)', conf: REV_CONF, key: 's..k' },
    {
      label: 'empty-only.conf s.k (target = plain, new block appended)',
      conf: EMPTY_ONLY_CONF,
      key: 's.k',
    },
    {
      label: 'plain-only.conf s..k (target = empty subsection, new block appended)',
      conf: PLAIN_ONLY_CONF,
      key: 's..k',
    },
  ];

  describe('Given twin repos seeded with plain and/or empty-subsection blocks', () => {
    describe('When git and tsgit each set the targeted key to v', () => {
      it.each(SET_SUBSECTION_TARGET_MATRIX)(
        'Then only the targeted block is written, the other survives untouched, for "$label"',
        async ({ conf, key }) => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, conf);

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', peerConfigPath, key, 'v']);
          expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          await configSet(ctx, { key, value: 'v', scope: 'local' });

          // Assert
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(peerConfig);
        },
        60_000,
      );
    });
  });

  describe('Given an empty file and key "..k"', () => {
    describe('When git and tsgit each set ..k to v', () => {
      it('Then the file is [ ""]\\n\\tk = v\\n (row: empty-name set)', async () => {
        // Arrange
        const emptyConf = '[core]\n\trepositoryformatversion = 0\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, emptyConf);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '..k', 'v']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: '..k', value: 'v', scope: 'local' });

        // Assert — byte comparison from the empty-name section header onward
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        const extractFromEmpty = (content: string): string => {
          const idx = content.indexOf('[ "');
          return idx === -1 ? content : content.slice(idx);
        };
        expect(extractFromEmpty(oursConfig)).toBe(extractFromEmpty(peerConfig));
      }, 60_000);
    });
  });

  const UNSET_SUBSECTION_TARGET_MATRIX: ReadonlyArray<{ label: string; key: string }> = [
    { label: 's.k (target = plain)', key: 's.k' },
    { label: 's..k (target = empty subsection)', key: 's..k' },
  ];

  describe('Given both.conf seeded ([s] k=a and [s ""] k=b)', () => {
    describe('When git and tsgit each unset the targeted key', () => {
      it.each(UNSET_SUBSECTION_TARGET_MATRIX)(
        'Then the matching entry is removed (block pruned) and the other block survives for "$label"',
        async ({ key }) => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, BOTH_CONF);

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset', key]);
          expect(gitResult.ok, `git --unset failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          await unsetConfigEntry({ ctx, key, scope: 'local' });

          // Assert
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(peerConfig);
        },
        60_000,
      );
    });
  });

  describe('Given empty-only.conf seeded ([s ""] k=b only), GET s.k', () => {
    describe('When git and tsgit each read s.k', () => {
      it('Then git exits 1 with no output; tsgit returns value: undefined', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, EMPTY_ONLY_CONF);

        // Act — canonical git (exit 1 means key not found)
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--get', 's.k']);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stdout.trim()).toBe('');

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await getConfigValue({ ctx, key: 's.k', scope: 'local' });

        // Assert — tsgit also sees no value for the plain s.k key
        expect(result.value).toBeUndefined();
      }, 60_000);
    });
  });

  describe('Given both.conf seeded and GET s.k vs s..k', () => {
    describe('When git and tsgit each read s.k and s..k', () => {
      it('Then s.k=a and s..k=b regardless of block order', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, BOTH_CONF);

        // Act — canonical git GET
        const gitSK = tryRunGit(['config', '--file', peerConfigPath, '--get', 's.k']);
        expect(gitSK.ok, `git --get s.k failed: ${gitSK.stderr}`).toBe(true);
        expect(gitSK.stdout.trim()).toBe('a');

        const gitSEK = tryRunGit(['config', '--file', peerConfigPath, '--get', 's..k']);
        expect(gitSEK.ok, `git --get s..k failed: ${gitSEK.stderr}`).toBe(true);
        expect(gitSEK.stdout.trim()).toBe('b');

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        const resultSK = await getConfigValue({ ctx, key: 's.k', scope: 'local' });
        const resultSEK = await getConfigValue({ ctx, key: 's..k', scope: 'local' });

        // Assert
        expect(resultSK.value).toBe('a');
        expect(resultSEK.value).toBe('b');
      }, 60_000);
    });
  });

  describe('Given name-mix.conf seeded ([ ""] k=e · [s] k=a · [s ""] k=b)', () => {
    describe('When git and tsgit each --list and reconstruct key=value lines', () => {
      it('Then the reconstructed key=value lines match for ..k, s.k, and s..k', async () => {
        // Arrange — name-mix.conf: empty-name section plus two [s] variants
        const nameMixConf =
          '[core]\n\trepositoryformatversion = 0\n[ ""]\n\tk = e\n[s]\n\tk = a\n[s ""]\n\tk = b\n';
        const { peerConfigPath } = await seedTwinConfigs(pair, nameMixConf);

        // Act — canonical git --list (no -z for human-readable key=value)
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--list']);
        expect(gitResult.ok, `git --list failed: ${gitResult.stderr}`).toBe(true);
        const gitLines = gitResult.stdout
          .split('\n')
          .filter((l) => l.startsWith('..k') || l.startsWith('s.k') || l.startsWith('s..k'));

        // Act — tsgit configList
        const ctx = createNodeContext({ workDir: pair.ours });
        const listResult = await configList(ctx, { scope: 'local' });
        const tsgitLines = listResult.entries
          .filter((e) => e.key === '..k' || e.key === 's.k' || e.key === 's..k')
          .map((e) => `${e.key}=${e.value ?? ''}`);

        // Assert — same key=value pairs (order-independent via sort)
        expect([...tsgitLines].sort()).toEqual([...gitLines].sort());
      }, 60_000);
    });
  });

  // ---------------------------------------------------------------------------
  // New-name grammar interop twins — --rename-section and --remove-section parity
  // ---------------------------------------------------------------------------

  type SectionOpRow = {
    label: string;
    conf: string;
    gitArgs: string[];
    run: (ctx: ReturnType<typeof createNodeContext>) => Promise<unknown>;
  };

  const MIX_CONF =
    '[core]\n\trepositoryformatversion = 0\n[s]\n\tk = a\n[s "x"]\n\tk = b\n[s ""]\n\tk = c\n';
  const NAME_MIX_CONF =
    '[core]\n\trepositoryformatversion = 0\n[ ""]\n\tk = e\n[s]\n\tk = a\n[s ""]\n\tk = b\n';

  const SECTION_RENAME_REMOVE_MATRIX: ReadonlyArray<SectionOpRow> = [
    {
      label: 'both.conf --remove-section s (plain)',
      conf: BOTH_CONF,
      gitArgs: ['--remove-section', 's'],
      run: (ctx) => removeConfigSection({ ctx, sectionName: 's' }),
    },
    {
      label: 'both.conf --remove-section s. (trailing-dot)',
      conf: BOTH_CONF,
      gitArgs: ['--remove-section', 's.'],
      run: (ctx) => removeConfigSection({ ctx, sectionName: 's.' }),
    },
    {
      label: 'both.conf --rename-section s t',
      conf: BOTH_CONF,
      gitArgs: ['--rename-section', 's', 't'],
      run: (ctx) => renameConfigSection({ ctx, oldName: 's', newName: 't' }),
    },
    {
      label: 'both.conf --rename-section s. t.',
      conf: BOTH_CONF,
      gitArgs: ['--rename-section', 's.', 't.'],
      run: (ctx) => renameConfigSection({ ctx, oldName: 's.', newName: 't.' }),
    },
    {
      label: 'both.conf --rename-section s. t (trailing-dot to plain)',
      conf: BOTH_CONF,
      gitArgs: ['--rename-section', 's.', 't'],
      run: (ctx) => renameConfigSection({ ctx, oldName: 's.', newName: 't' }),
    },
    {
      label: 'mix.conf --rename-section s t',
      conf: MIX_CONF,
      gitArgs: ['--rename-section', 's', 't'],
      run: (ctx) => renameConfigSection({ ctx, oldName: 's', newName: 't' }),
    },
    {
      label: 'mix.conf --rename-section s.x t.y',
      conf: MIX_CONF,
      gitArgs: ['--rename-section', 's.x', 't.y'],
      run: (ctx) => renameConfigSection({ ctx, oldName: 's.x', newName: 't.y' }),
    },
    {
      label: 'name-mix.conf --remove-section . (empty-name)',
      conf: NAME_MIX_CONF,
      gitArgs: ['--remove-section', '.'],
      run: (ctx) => removeConfigSection({ ctx, sectionName: '.' }),
    },
    {
      label: 'name-mix.conf --rename-section . t',
      conf: NAME_MIX_CONF,
      gitArgs: ['--rename-section', '.', 't'],
      run: (ctx) => renameConfigSection({ ctx, oldName: '.', newName: 't' }),
    },
  ];

  describe('Given a config seeded with a plain, subsectioned, or empty-subsection mix', () => {
    describe('When git and tsgit each --rename-section or --remove-section by raw name', () => {
      it.each(SECTION_RENAME_REMOVE_MATRIX)(
        'Then the resulting config bytes are identical for "$label"',
        async ({ conf, gitArgs, run }) => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, conf);

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', peerConfigPath, ...gitArgs]);
          expect(gitResult.ok, `git ${gitArgs.join(' ')} failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          await run(ctx);

          // Assert — byte-identical
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(peerConfig);
        },
        60_000,
      );
    });
  });

  describe('Given refusal conditions for new-name grammar', () => {
    const seedConf = '[s]\n\tk = a\n';

    describe('When git and tsgit both refuse invalid new name "t_x"', () => {
      it('Then git exits non-zero with "invalid section name" and tsgit throws INVALID_OPTION with matching reason', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, seedConf);

        // Act — git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          's',
          't_x',
        ]);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toMatch(/invalid section name/i);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        let caught: TsgitError | undefined;
        try {
          await renameConfigSection({ ctx, oldName: 's', newName: 't_x' });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert — tsgit throws INVALID_OPTION with reason matching the grammar refusal
        expect(caught?.data).toMatchObject({
          code: 'INVALID_OPTION',
          option: 'config',
          reason: 'invalid section name: t_x',
        });
      }, 60_000);
    });

    describe('When git and tsgit both refuse empty new name ""', () => {
      it('Then git exits non-zero with "invalid section name" and tsgit throws INVALID_OPTION', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, seedConf);

        // Act — git
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          's',
          '',
        ]);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toMatch(/invalid section name/i);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        let caught: TsgitError | undefined;
        try {
          await renameConfigSection({ ctx, oldName: 's', newName: '' });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toMatchObject({
          code: 'INVALID_OPTION',
          option: 'config',
          reason: 'invalid section name: ',
        });
      }, 60_000);
    });

    describe('When git and tsgit both refuse an old name that does not resolve to an existing section', () => {
      const LOOKUP_MISS_ROWS: ReadonlyArray<{
        readonly label: string;
        readonly seed: string;
        readonly oldName: string;
        readonly newName: string;
        readonly expectedName: string;
      }> = [
        {
          label: 'a missing old name (lookup miss)',
          seed: seedConf,
          oldName: 't.y',
          newName: 'u',
          expectedName: 't.y',
        },
        {
          label: 'an old name with bad chars (lookup miss, not grammar error)',
          seed: seedConf,
          oldName: 'bad!name',
          newName: 't',
          expectedName: 'bad!name',
        },
        {
          label: 'a case-mismatched old name ("s" vs [S])',
          seed: '[S]\n\tk = a\n',
          oldName: 's',
          newName: 't',
          expectedName: 's',
        },
      ];

      it.each(LOOKUP_MISS_ROWS)(
        'Then git exits non-zero with "no such section" and tsgit throws CONFIG_SECTION_NOT_FOUND with name "$expectedName" for $label',
        async ({ seed, oldName, newName, expectedName }) => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, seed);

          // Act — git
          const gitResult = tryRunGit([
            'config',
            '--file',
            peerConfigPath,
            '--rename-section',
            oldName,
            newName,
          ]);
          expect(gitResult.ok).toBe(false);
          expect(gitResult.stderr).toMatch(/no such section/i);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          let caught: TsgitError | undefined;
          try {
            await renameConfigSection({ ctx, oldName, newName });
          } catch (err) {
            caught = err as TsgitError;
          }

          // Assert — old name never validated; tsgit carries raw input in error
          expect(caught?.data).toMatchObject({
            code: 'CONFIG_SECTION_NOT_FOUND',
            name: expectedName,
            scope: 'local',
          });
        },
        60_000,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Identity matrix — remaining pinned rows (reads, add, unset-all, section ops)
  // ---------------------------------------------------------------------------

  describe('Given rev.conf seeded ([s ""] k=b then [s] k=a), GET both keys', () => {
    describe('When git and tsgit each read s.k and s..k', () => {
      it('Then s.k=a and s..k=b — read identity is order-independent', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, REV_CONF);

        // Act — canonical git
        const gitSK = tryRunGit(['config', '--file', peerConfigPath, '--get', 's.k']);
        expect(gitSK.ok, `git --get s.k failed: ${gitSK.stderr}`).toBe(true);
        expect(gitSK.stdout.trim()).toBe('a');
        const gitSEK = tryRunGit(['config', '--file', peerConfigPath, '--get', 's..k']);
        expect(gitSEK.ok, `git --get s..k failed: ${gitSEK.stderr}`).toBe(true);
        expect(gitSEK.stdout.trim()).toBe('b');

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        const plain = await getConfigValue({ ctx, key: 's.k', scope: 'local' });
        const empty = await getConfigValue({ ctx, key: 's..k', scope: 'local' });

        // Assert
        expect(plain.value).toBe('a');
        expect(empty.value).toBe('b');
      }, 60_000);
    });
  });

  describe('Given plain-only.conf seeded ([s] k=a only), GET s..k', () => {
    describe('When git and tsgit each read s..k', () => {
      it('Then git exits 1 with no output and tsgit returns value: undefined (reverse identity)', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, PLAIN_ONLY_CONF);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--get', 's..k']);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stdout.trim()).toBe('');

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        const result = await getConfigValue({ ctx, key: 's..k', scope: 'local' });

        // Assert
        expect(result.value).toBeUndefined();
      }, 60_000);
    });
  });

  describe('Given both.conf seeded, --get-all on both keys', () => {
    describe('When git and tsgit each get-all s.k and s..k', () => {
      it('Then each key yields exactly its own block value', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, BOTH_CONF);

        // Act — canonical git
        const gitSK = tryRunGit(['config', '--file', peerConfigPath, '--get-all', 's.k']);
        expect(gitSK.ok, `git --get-all s.k failed: ${gitSK.stderr}`).toBe(true);
        expect(gitSK.stdout.trim()).toBe('a');
        const gitSEK = tryRunGit(['config', '--file', peerConfigPath, '--get-all', 's..k']);
        expect(gitSEK.ok, `git --get-all s..k failed: ${gitSEK.stderr}`).toBe(true);
        expect(gitSEK.stdout.trim()).toBe('b');

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        const plain = await configGetAll(ctx, { key: 's.k', scope: 'local' });
        const empty = await configGetAll(ctx, { key: 's..k', scope: 'local' });

        // Assert
        expect(plain.values.map((v) => v.value)).toEqual(['a']);
        expect(empty.values.map((v) => v.value)).toEqual(['b']);
      }, 60_000);
    });
  });

  describe('Given [S] k=a seeded (upper-case section header)', () => {
    describe('When git and tsgit each set s.k to v (case-insensitive entry write)', () => {
      it('Then the [S] block is rewritten in place, byte-identical', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(
          pair,
          '[core]\n\trepositoryformatversion = 0\n[S]\n\tk = a\n',
        );

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 's.k', 'v']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 's.k', value: 'v', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given [s ""] k=v seeded, --add s..k v2', () => {
    describe('When git and tsgit each append a second value inside [s ""]', () => {
      it('Then both files hold k=v then k=v2 inside the [s ""] block, byte-identical', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(
          pair,
          '[core]\n\trepositoryformatversion = 0\n[s ""]\n\tk = v\n',
        );

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--add', 's..k', 'v2']);
        expect(gitResult.ok, `git --add failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit (appendEntry op targets the empty subsection)
        const ctx = createNodeContext({ workDir: pair.ours });
        await updateConfigOperations(ctx, [
          { kind: 'appendEntry', section: 's', subsection: '', key: 'k', value: 'v2' },
        ]);

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given a core-only config, set s..k from scratch', () => {
    describe('When git and tsgit each set s..k to v', () => {
      it('Then both create a [s ""] block with k = v, byte-identical', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(
          pair,
          '[core]\n\trepositoryformatversion = 0\n',
        );

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 's..k', 'v']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 's..k', value: 'v', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given [s]k=a · [s ""]k=b · [s]k=c seeded, --unset-all s.k', () => {
    describe('When git and tsgit each unset-all the plain key', () => {
      it('Then both [s] blocks are cleared and pruned; [s ""] k=b survives, byte-identical', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(
          pair,
          '[core]\n\trepositoryformatversion = 0\n[s]\n\tk = a\n[s ""]\n\tk = b\n[s]\n\tk = c\n',
        );

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset-all', 's.k']);
        expect(gitResult.ok, `git --unset-all failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnsetAll(ctx, { key: 's.k', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  describe('Given [s ""]k=a · [s ""]k=b · [s]k=c seeded, --unset-all s..k', () => {
    describe('When git and tsgit each unset-all the empty-subsection key', () => {
      it('Then both [s ""] blocks are cleared and pruned; [s] k=c survives, byte-identical', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(
          pair,
          '[core]\n\trepositoryformatversion = 0\n[s ""]\n\tk = a\n[s ""]\n\tk = b\n[s]\n\tk = c\n',
        );

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--unset-all', 's..k']);
        expect(gitResult.ok, `git --unset-all failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configUnsetAll(ctx, { key: 's..k', scope: 'local' });

        // Assert
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });
  });

  const MULTI_CONF =
    '[core]\n\trepositoryformatversion = 0\n[s]\n\tk = a\n[s "x"]\n\tk = b\n[s]\n\tk = c\n';
  const RAW_NAME_AMBIGUITY_CONF =
    '[core]\n\trepositoryformatversion = 0\n[a.b]\n\tk = p\n[a "b"]\n\tk = q\n';
  const DOT_X_CONF = '[core]\n\trepositoryformatversion = 0\n[ "x"]\n\tk = e\n';

  const SECTION_RENAME_REMOVE_VARIANT_MATRIX: ReadonlyArray<SectionOpRow> = [
    {
      label: 'mix.conf --rename-section s t.y (plain to dotted)',
      conf: MIX_CONF,
      gitArgs: ['--rename-section', 's', 't.y'],
      run: (ctx) => configRenameSectionCmd(ctx, { oldName: 's', newName: 't.y', scope: 'local' }),
    },
    {
      label: 'mix.conf --rename-section s.x t (dotted to plain)',
      conf: MIX_CONF,
      gitArgs: ['--rename-section', 's.x', 't'],
      run: (ctx) => configRenameSectionCmd(ctx, { oldName: 's.x', newName: 't', scope: 'local' }),
    },
    {
      label: 'multi-block plain --rename-section s t (both blocks renamed)',
      conf: MULTI_CONF,
      gitArgs: ['--rename-section', 's', 't'],
      run: (ctx) => configRenameSectionCmd(ctx, { oldName: 's', newName: 't', scope: 'local' }),
    },
    {
      label: 'multi-block plain --remove-section s (both blocks removed)',
      conf: MULTI_CONF,
      gitArgs: ['--remove-section', 's'],
      run: (ctx) => removeConfigSection({ ctx, sectionName: 's' }),
    },
    {
      label: 'raw-name ambiguity --remove-section a.b (both blocks removed)',
      conf: RAW_NAME_AMBIGUITY_CONF,
      gitArgs: ['--remove-section', 'a.b'],
      run: (ctx) => removeConfigSection({ ctx, sectionName: 'a.b' }),
    },
    {
      label: 'named empty-name-family --rename-section .x t',
      conf: DOT_X_CONF,
      gitArgs: ['--rename-section', '.x', 't'],
      run: (ctx) => configRenameSectionCmd(ctx, { oldName: '.x', newName: 't', scope: 'local' }),
    },
    {
      label: 'named empty-name-family --remove-section .x',
      conf: DOT_X_CONF,
      gitArgs: ['--remove-section', '.x'],
      run: (ctx) => removeConfigSection({ ctx, sectionName: '.x' }),
    },
  ];

  describe('Given twin repos seeded with dotted/multi-block/raw-name-ambiguous sections', () => {
    describe('When git and tsgit each --rename-section or --remove-section', () => {
      it.each(SECTION_RENAME_REMOVE_VARIANT_MATRIX)(
        'Then the resulting config bytes are identical for "$label"',
        async ({ conf, gitArgs, run }) => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, conf);

          // Act — canonical git
          const gitResult = tryRunGit(['config', '--file', peerConfigPath, ...gitArgs]);
          expect(gitResult.ok, `git ${gitArgs.join(' ')} failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          await run(ctx);

          // Assert
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(peerConfig);
        },
        60_000,
      );
    });
  });

  describe('Given remove-section refusal rows', () => {
    describe('When git and tsgit each --remove-section s. on plain-only.conf', () => {
      it('Then git dies with "no such section: s." and tsgit throws CONFIG_SECTION_NOT_FOUND with name s.', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, PLAIN_ONLY_CONF);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--remove-section', 's.']);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toMatch(/no such section: s\.\s*$/m);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        let caught: TsgitError | undefined;
        try {
          await removeConfigSection({ ctx, sectionName: 's.' });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({
          code: 'CONFIG_SECTION_NOT_FOUND',
          name: 's.',
          scope: 'local',
        });
      }, 60_000);
    });

    describe('When git and tsgit each --remove-section s on empty-only.conf', () => {
      it('Then git dies with "no such section: s" and tsgit throws CONFIG_SECTION_NOT_FOUND with name s', async () => {
        // Arrange
        const { peerConfigPath } = await seedTwinConfigs(pair, EMPTY_ONLY_CONF);

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--remove-section', 's']);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toMatch(/no such section: s\s*$/m);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        let caught: TsgitError | undefined;
        try {
          await removeConfigSection({ ctx, sectionName: 's' });
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data).toEqual({
          code: 'CONFIG_SECTION_NOT_FOUND',
          name: 's',
          scope: 'local',
        });
      }, 60_000);
    });
  });

  describe('Given same-line header blocks seeded into twin configs', () => {
    const RENAME_ROWS: ReadonlyArray<{
      readonly label: string;
      readonly bytes: string;
      readonly oldName: string;
      readonly newName: string;
    }> = [
      { label: 'a same-line entry', bytes: '[a] key = v\n', oldName: 'a', newName: 'b' },
      {
        label: 'a same-line entry with a body',
        bytes: '[a] key = v\n\tk2 = w\n',
        oldName: 'a',
        newName: 'b',
      },
      {
        label: 'a same-line valueless entry (N3)',
        bytes: '[a] key\n',
        oldName: 'a',
        newName: 'b',
      },
      {
        label: 'trailing spaces after the bracket (N4)',
        bytes: '[a]  \n\tk = v\n',
        oldName: 'a',
        newName: 'b',
      },
      { label: 'a raw no-space tail (C1)', bytes: '[a]   key=v\n', oldName: 'a', newName: 'b' },
      {
        label: 'a trailing comment in the tail (C2)',
        bytes: '[a] key = v ; cmt\n',
        oldName: 'a',
        newName: 'b',
      },
      {
        label: 'a continuation tail (C7)',
        bytes: '[a] key = one\\\n  two\n',
        oldName: 'a',
        newName: 'b',
      },
    ];

    describe('When git and tsgit each --rename-section', () => {
      it.each(RENAME_ROWS)(
        'Then the renamed config bytes are identical for "$label"',
        async ({ bytes, oldName, newName }) => {
          // Arrange — same starting bytes in both repos, no preamble
          const { peerConfigPath } = await seedTwinConfigs(pair, bytes);

          // Act — canonical git
          const gitResult = tryRunGit([
            'config',
            '--file',
            peerConfigPath,
            '--rename-section',
            oldName,
            newName,
          ]);
          expect(gitResult.ok, `git --rename-section failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          await configRenameSectionCmd(ctx, { oldName, newName, scope: 'local' });

          // Assert
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(peerConfig);
        },
        60_000,
      );
    });

    const REMOVE_ROWS: ReadonlyArray<{
      readonly label: string;
      readonly bytes: string;
      readonly sectionName: string;
    }> = [
      { label: 'a same-line block', bytes: '[a] key = v\n', sectionName: 'a' },
      {
        label: 'a same-line block before a section (C3)',
        bytes: '[a] key = v\n\tk2=w\n[c]\n\tk3=x\n',
        sectionName: 'a',
      },
      {
        label: 'one of two same-line blocks (C5)',
        bytes: '[a] k1 = v1\n[b] k2 = v2\n',
        sectionName: 'a',
      },
      {
        label: 'a section below an orphan line (N7)',
        bytes: 'o = 1\n[a]\n\tk = v\n',
        sectionName: 'a',
      },
    ];

    describe('When git and tsgit each --remove-section', () => {
      it.each(REMOVE_ROWS)(
        'Then the resulting config bytes are identical for "$label"',
        async ({ bytes, sectionName }) => {
          // Arrange
          const { peerConfigPath } = await seedTwinConfigs(pair, bytes);

          // Act — canonical git
          const gitResult = tryRunGit([
            'config',
            '--file',
            peerConfigPath,
            '--remove-section',
            sectionName,
          ]);
          expect(gitResult.ok, `git --remove-section failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          await configRemoveSection(ctx, { name: sectionName, scope: 'local' });

          // Assert
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(peerConfig);
        },
        60_000,
      );
    });

    // In-repo (no --file), git's repository-discovery config read dies on a
    // malformed line ANYWHERE in .git/config — even for the config porcelain
    // operating on a sibling section. Only that in-repo refusal is pinned
    // here: git's rewrite machinery in `--file` mode (no repository
    // discovery) tolerates these same bytes, but tsgit has no file-scope
    // surface to compare it against. tsgit's local-scope commands mirror the
    // in-repo path, whose discovery read tokenizes the whole file.
    const MALFORMED_SIBLING_ROWS: ReadonlyArray<{
      readonly label: string;
      readonly bytes: string;
      readonly op: 'rename' | 'remove';
      readonly sectionName: string;
    }> = [
      {
        label: 'rename beside a bad-key block (D2a)',
        bytes: '[a]\n\tbad!key = v\n[b]\n\tk = w\n',
        op: 'rename',
        sectionName: 'b',
      },
      {
        label: 'rename of the bad-key block itself (D2c)',
        bytes: '[a]\n\tbad!key = v\n[b]\n\tk = w\n',
        op: 'rename',
        sectionName: 'a',
      },
      {
        label: 'remove beside a bad-key block (D2b)',
        bytes: '[a]\n\tbad!key = v\n[b]\n\tk = w\n',
        op: 'remove',
        sectionName: 'b',
      },
      {
        label: 'remove beside a malformed-value block (D2d)',
        bytes: '[a]\n\tk = "unclosed\n[b]\n\tk = w\n',
        op: 'remove',
        sectionName: 'b',
      },
    ];

    describe('When git (in-repo) and tsgit each edit a section beside a malformed line', () => {
      it.each(MALFORMED_SIBLING_ROWS)(
        'Then both refuse and the config bytes are untouched for "$label"',
        async ({ bytes, op, sectionName }) => {
          // Arrange — same malformed bytes in both repos' own .git/config
          await seedTwinConfigs(pair, bytes);
          const gitArgs =
            op === 'rename'
              ? ['-C', pair.peer, 'config', '--rename-section', sectionName, 'z']
              : ['-C', pair.peer, 'config', '--remove-section', sectionName];

          // Act — canonical git operating on its own repo config
          const gitResult = tryRunGitWithExit(gitArgs);

          // Act — tsgit local scope on its own repo config
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            if (op === 'rename') {
              await configRenameSectionCmd(ctx, {
                oldName: sectionName,
                newName: 'z',
                scope: 'local',
              });
            } else {
              await configRemoveSection(ctx, { name: sectionName, scope: 'local' });
            }
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
          }

          // Assert — git refuses at discovery with the bad line named
          expect(gitResult.exitCode).toBe(128);
          expect(gitResult.stderr).toContain('bad config line 2');

          // Assert — tsgit refuses with the same line in its structured data
          expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_PARSE_ERROR');
          if (data.code === 'CONFIG_PARSE_ERROR') {
            expect(data.line).toBe(2);
          }

          // Assert — neither tool touched the bytes
          const { oursConfig, peerConfig } = await readTwinConfigs(pair);
          expect(oursConfig).toBe(bytes);
          expect(peerConfig).toBe(bytes);
        },
        60_000,
      );
    });
  });

  describe('Given chained section headers on one physical line', () => {
    // Each row seeds identical config bytes into both repos, reads back via
    // canonical git, and reconstructs git's --list stdout from tsgit's
    // structured entries — the library emits data, the test renders the display.
    const CHAIN_READ_MATRIX: ReadonlyArray<{ label: string; bytes: string }> = [
      { label: '[a][b] then a body entry', bytes: '[a][b]\nx=1\n' },
      { label: '[a][b]k=1 same-line no gap', bytes: '[a][b]k=1\n' },
      { label: '[a] [b] k=1 with gaps', bytes: '[a] [b] k=1\n' },
      { label: '[a][b][c] three-header chain', bytes: '[a][b][c] k=1\n' },
      { label: '[a] then [b][c] chain on its own line', bytes: '[a]\n[b][c]\nk=1\n' },
      { label: '[a][b "s"] plain then subsectioned', bytes: '[a][b "s"] k=1\n' },
      { label: '[a "s"][b] subsectioned then plain', bytes: '[a "s"][b] k=1\n' },
      { label: '[a][b] no entry — two empty sections', bytes: '[a][b]\n' },
    ];

    describe('When git and tsgit read --list', () => {
      it.each(CHAIN_READ_MATRIX)(
        'Then the reconstructed --list matches git byte-for-byte for $label',
        async ({ bytes }) => {
          // Arrange — write the fixture into ours .git/config
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, bytes, 'utf8');

          // Act — canonical git --list (scoped to the file, no preamble)
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);
          expect(gitResult.ok, `git --list failed: ${gitResult.stderr}`).toBe(true);

          // Act — tsgit configList, reconstructing git's --list lines
          const ctx = createNodeContext({ workDir: pair.ours });
          const result = await configList(ctx, { scope: 'local' });
          const reconstructed = result.entries
            .map((e) => (e.value === null ? `${e.key}\n` : `${e.key}=${e.value}\n`))
            .join('');

          // Assert — byte-identical reconstruction
          expect(reconstructed).toBe(gitResult.stdout);
        },
        60_000,
      );
    });

    // git refuses each of these unquoted headers at line 1 (exit 128).
    const CHAIN_REFUSE_MATRIX: ReadonlyArray<{ label: string; bytes: string }> = [
      { label: 'whitespace before the close `[a ]`', bytes: '[a ]\nk=1\n' },
      { label: 'whitespace after the open `[ a]`', bytes: '[ a]\nk=1\n' },
      { label: 'interior whitespace `[a b]`', bytes: '[a b]\nk=1\n' },
      { label: 'padded `[ core ]`', bytes: '[ core ]\nk=1\n' },
    ];

    describe('When git and tsgit parse a whitespace-bearing unquoted header', () => {
      it.each(CHAIN_REFUSE_MATRIX)(
        'Then both refuse at line 1 for $label',
        async ({ bytes }) => {
          // Arrange
          const oursConfigPath = path.join(pair.ours, '.git', 'config');
          await writeFile(oursConfigPath, bytes, 'utf8');

          // Act — canonical git refuses with "bad config line 1"
          const gitResult = tryRunGit(['config', '--file', oursConfigPath, '--list']);
          expect(gitResult.ok).toBe(false);
          const lineMatch = /bad config line (\d+)/i.exec(gitResult.stderr);
          expect(lineMatch, `expected 'bad config line N' in: ${gitResult.stderr}`).not.toBeNull();
          expect(Number((lineMatch as RegExpExecArray)[1])).toBe(1);

          // Act — tsgit
          const ctx = createNodeContext({ workDir: pair.ours });
          let tsgitError: TsgitError | undefined;
          try {
            await readConfig(ctx);
          } catch (err) {
            if (err instanceof TsgitError) tsgitError = err;
            else throw err;
          }

          // Assert — tsgit throws CONFIG_PARSE_ERROR at the same 1-based line
          expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
          const data = (tsgitError as TsgitError).data;
          expect(data.code).toBe('CONFIG_PARSE_ERROR');
          if (data.code === 'CONFIG_PARSE_ERROR') {
            expect(data.line).toBe(1);
          }
        },
        60_000,
      );
    });

    describe('When git and tsgit each rename the first chained section `a` to `c`', () => {
      it('Then the chain line keys on `a` and the resulting bytes are identical', async () => {
        // Arrange — `[a][b]` keys on its first header; the `[b]` tail is raw
        const { peerConfigPath } = await seedTwinConfigs(pair, '[a][b]\nx=1\n');

        // Act — canonical git (--file is lenient enough to find `a`)
        const gitResult = tryRunGit([
          'config',
          '--file',
          peerConfigPath,
          '--rename-section',
          'a',
          'c',
        ]);
        expect(gitResult.ok, `git --rename-section failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configRenameSectionCmd(ctx, { oldName: 'a', newName: 'c', scope: 'local' });

        // Assert — byte-identical: `[c]\n\t[b]\nx=1\n`
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });

    describe('When git and tsgit each set the chained-section key b.x to v2', () => {
      it('Then the chain line is preserved and the resulting bytes are identical', async () => {
        // Arrange — `b` is the last header, so the body entry keys under it
        const { peerConfigPath } = await seedTwinConfigs(pair, '[a][b]\nx=1\n');

        // Act — canonical git
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, 'b.x', 'v2']);
        expect(gitResult.ok, `git config set failed: ${gitResult.stderr}`).toBe(true);

        // Act — tsgit
        const ctx = createNodeContext({ workDir: pair.ours });
        await configSet(ctx, { key: 'b.x', value: 'v2', scope: 'local' });

        // Assert — byte-identical: `[a][b]\n\tx = v2\n`
        const { oursConfig, peerConfig } = await readTwinConfigs(pair);
        expect(oursConfig).toBe(peerConfig);
      }, 60_000);
    });

    describe('When git and tsgit each --remove-section the non-leading chained section `b`', () => {
      it('Then both refuse with "no such section" and leave the bytes unchanged', async () => {
        // Arrange — the line keys on its first header `a`, so `b` matches nothing
        const { oursConfigPath, peerConfigPath } = await seedTwinConfigs(pair, '[a][b]\nx=1\n');

        // Act — canonical git dies with "no such section: b" (bytes untouched)
        const gitResult = tryRunGit(['config', '--file', peerConfigPath, '--remove-section', 'b']);
        expect(gitResult.ok).toBe(false);
        expect(gitResult.stderr).toMatch(/no such section: b\s*$/m);

        // Act — tsgit throws CONFIG_SECTION_NOT_FOUND, leaving its file untouched
        const ctx = createNodeContext({ workDir: pair.ours });
        let tsgitError: TsgitError | undefined;
        try {
          await removeConfigSection({ ctx, sectionName: 'b' });
        } catch (err) {
          if (err instanceof TsgitError) tsgitError = err;
          else throw err;
        }
        expect(tsgitError, 'expected tsgit to throw TsgitError').not.toBeUndefined();
        expect((tsgitError as TsgitError).data.code).toBe('CONFIG_SECTION_NOT_FOUND');

        // Assert — both files unchanged and byte-identical
        const oursConfig = await readFile(oursConfigPath, 'utf8');
        const peerConfig = await readFile(peerConfigPath, 'utf8');
        expect(oursConfig).toBe('[a][b]\nx=1\n');
        expect(peerConfig).toBe('[a][b]\nx=1\n');
      }, 60_000);
    });
  });

  describe('Given the developer machine may have its own real global git config', () => {
    describe('When a node-backed context resolves its global-scope paths', () => {
      it('Then the pinned test sentinel is read, never the real HOME/XDG_CONFIG_HOME', async () => {
        // Arrange
        const ctx = createNodeContext({ workDir: pair.ours });

        // Assert — the resolved paths ARE the pinned, non-existent test
        // sentinel (proves the vitest-level env pin took effect, not merely
        // that these keys happen to be absent from a real config). Without
        // the pin, `${os.homedir()}/.gitconfig` exists on a machine with any
        // git identity configured — this assertion fails on an unpinned run.
        expect(ctx.fs.homedir()).toBe(process.env['HOME']);
        expect(existsSync(`${ctx.fs.homedir()}/.gitconfig`)).toBe(false);
        expect(existsSync(`${ctx.fs.xdgConfigHome()}/git/config`)).toBe(false);
      });
    });
  });

  describe('Given a valid config accepted by a first tsgit command, then canonical git rewrites the value in place', () => {
    describe('When git and the same warm tsgit session each read the repository again', () => {
      it('Then both refuse, naming the same key and value', async () => {
        // Arrange — one Context/session reused across both "commands": the
        // epoch and its verdict memos are session-keyed, so a fresh
        // createNodeContext per call (this file's usual pattern, chosen to
        // bypass the cache between UNRELATED assertions) would defeat this
        // one, which is specifically about freshness WITHIN one session.
        const configPath = path.join(pair.ours, '.git', 'config');
        await writeFile(configPath, '[core]\n\tsparseCheckout = true\n', 'utf8');
        const ctx = createNodeContext({ workDir: pair.ours });
        await assertOperationalRepository(ctx);

        // Act — a real `git config` process rewrites the value, bypassing
        // every tsgit config writer (and its invalidateConfigCache pairing);
        // both tools are then pointed back at the repository.
        const rewrite = tryRunGitWithExit([
          '-C',
          pair.ours,
          'config',
          'core.sparseCheckout',
          'maybe',
        ]);
        expect(rewrite.exitCode).toBe(0);
        const gitResult = tryRunGitWithExit(['-C', pair.ours, 'status', '--porcelain']);
        let caught: unknown;
        try {
          await assertOperationalRepository(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert — git's own fatal line, rebuilt from tsgit's refusal data.
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as unknown as Record<string, unknown>;
        expect(data).toEqual({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'core.sparsecheckout',
          source: configPath,
          value: 'maybe',
        });
        expect(gitResult.exitCode).toBe(128);
        expect(gitResult.stderr).toBe(
          `fatal: bad boolean config value '${data['value'] as string}' for '${data['key'] as string}'\n`,
        );
        // git's in-place rewrite touched the value alone.
        expect(await readFile(configPath, 'utf8')).toBe('[core]\n\tsparseCheckout = maybe\n');
      });
    });
  });

  const EMPTIED_SECTIONS: ReadonlyArray<{ readonly label: string; readonly text: string }> = [
    {
      label: 'a comment line right before the header keeps it',
      text: '# c\n[a]\n\tkey = v\n[b]\n',
    },
    {
      label: 'a `;` comment before the header keeps it, a blank line between them or not',
      text: '; c\n\n[a]\n\tkey = v\n[b]\n',
    },
    {
      label: 'a comment that ends the section before keeps the header',
      text: '[b]\n\ty = 1\n# c\n[a]\n\tkey = v\n',
    },
    {
      label: 'a comment before the last entry of the section before does not',
      text: '[b]\n# c\n\ty = 1\n[a]\n\tkey = v\n',
    },
    {
      label: 'a comment on the header line of the section before keeps the header',
      text: '[b] # c\n[a]\n\tkey = v\n',
    },
    {
      label: 'a comment before the header of an empty section before does not',
      text: '# c\n[b]\n[a]\n\tkey = v\n',
    },
    {
      label: 'a comment on the line of the value does not',
      text: '[a]\n\tkey = v # c\n[b]\n',
    },
    {
      label: 'a comment after the next header does not',
      text: '[a]\n\tkey = v\n[b] # c\n',
    },
    {
      label: 'a comment after the key at the end of the file keeps the header',
      text: '[a]\n\tkey = v\n; c',
    },
    {
      label: 'the blank lines between the entry before and the header go with it',
      text: '[b]\n\ty = 1\n\n[a]\n\tkey = v\n[c]\n',
    },
    {
      label: 'the blank lines before the first header of the file go with it',
      text: '\n[a]\n\tkey = v\n',
    },
    {
      label: 'the empty headers of the same section next to it go with it',
      text: '[a]\n[a]\n\tkey = v\n[a]\n[b]\n',
    },
    {
      label: 'a key under a repeated header keeps every header',
      text: '[a]\n\tkey = v\n[a]\n\ty = 1\n',
    },
    {
      label: 'a header before it on the same line stays',
      text: '[b][a]\n\tkey = v\n[c]\n',
    },
    {
      label: 'a header after it on the same line stays',
      text: '[a]\n\tkey = v\n[a][c]\n',
    },
    {
      label: 'the header kept from a shared line keeps its spelling',
      text: '  [A]   key = v\n\ty = 1\n',
    },
    {
      label: 'every value goes, and the header with them, but for a comment near one of them',
      text: '# c\n[a]\n\tkey = 1\n\tkey = 2\n[b]\n[a]\n\tkey = 3\n',
    },
    {
      label: 'a comment between two values keeps the header',
      text: '[a]\n\tkey = 1\n# c\n\tkey = 2\n',
    },
    {
      label: 'a byte order mark stays, on a line of its own',
      text: '\uFEFF[a]\n\tkey = v\n[b]\n',
    },
    {
      label: 'a byte order mark stays before a kept header',
      text: '\uFEFF[a] key = v\n\ty = 1\n',
    },
    {
      label: 'CRLF line ends stay on every kept line',
      text: '# c\r\n[a]\r\n\tkey = v\r\n[b]\r\n',
    },
    {
      label: 'a CRLF blank line after the value keeps only its LF',
      text: '[a]\r\n\tkey = v\r\n\r\n\ty = 1\r\n',
    },
    {
      label: 'a CR between the kept header and the value goes',
      text: '[a]\rkey = v\n\ty = 1\n',
    },
  ];

  describe('Given twin configs whose section loses its last value', () => {
    describe('When git and tsgit each unset every a.key', () => {
      it.each(EMPTIED_SECTIONS)('Then the files are identical: $label', async ({ text }) => {
        // Arrange
        const peerConfigPath = path.join(pair.peer, '.git', 'config');
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(peerConfigPath, text, 'utf8');
        await writeFile(oursConfigPath, text, 'utf8');
        runGit(['config', '--file', peerConfigPath, '--unset-all', 'a.key']);
        const sut = configUnsetAll;

        // Act
        await sut(createNodeContext({ workDir: pair.ours }), { key: 'a.key' });

        // Assert
        const result = await readFile(oursConfigPath, 'utf8');
        expect(result).toBe(await readFile(peerConfigPath, 'utf8'));
      });
    });
  });

  const WRITTEN_LAYOUTS: ReadonlyArray<{ readonly label: string; readonly text: string }> = [
    { label: 'a header after it on the same line starts a line of its own', text: '[a][b]\n' },
    { label: 'a header before it on the same line stays there', text: '[b][a]\n' },
    { label: 'a comment on the header line moves after the entry', text: '[a] # c\n' },
    { label: 'the white space after the header moves after the entry', text: '[a]  \n[b]\n' },
    { label: 'a header with no final newline is ended', text: '[a]' },
    { label: 'an entry of another key with no final newline is ended', text: '[a] x = 1' },
    { label: 'a CRLF header line keeps its line end', text: '[a]\r\n\r\n[b]\r\n' },
    {
      label: 'a CRLF blank line after the last entry stays before the new one',
      text: '[a]\r\n\tx = 1\r\n\r\n[b]\r\n',
    },
    { label: 'the last header of the section takes the entry', text: '[a]\n\tx = 1\n[a][b]\n' },
    { label: 'a text without the section gets it at its end', text: '[b] x = 1' },
    {
      label: 'a text that holds only a byte order mark gets the section before it',
      text: '\uFEFF',
    },
    {
      label: 'a header that shares the line of the value keeps its spelling',
      text: '  [A]\tkey = v\n[b]\n',
    },
    { label: 'two headers that share the line of the value stay', text: '[b][a] key = v # c\n' },
    {
      label: 'a CRLF blank line after the value keeps only its LF',
      text: '[a]\r\n\tkey = v\r\n\r\n[b]\r\n',
    },
  ];

  describe('Given twin configs laid out as git tells apart', () => {
    describe.each([
      {
        verb: 'set',
        flags: [],
        write: (ctx: Context) => configSet(ctx, { key: 'a.key', value: 'w' }),
      },
      {
        verb: 'append',
        flags: ['--add'],
        write: (ctx: Context) =>
          updateConfigOperations(ctx, [
            { kind: 'appendEntry', section: 'a', key: 'key', value: 'w' },
          ]),
      },
    ])('When git and tsgit each $verb a.key', ({ flags, write: sut }) => {
      it.each(WRITTEN_LAYOUTS)('Then the files are identical: $label', async ({ text }) => {
        // Arrange
        const peerConfigPath = path.join(pair.peer, '.git', 'config');
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(peerConfigPath, text, 'utf8');
        await writeFile(oursConfigPath, text, 'utf8');
        runGit(['config', '--file', peerConfigPath, ...flags, 'a.key', 'w']);

        // Act
        await sut(createNodeContext({ workDir: pair.ours }));

        // Assert
        const result = await readFile(oursConfigPath, 'utf8');
        expect(result).toBe(await readFile(peerConfigPath, 'utf8'));
      });
    });
  });

  describe('Given a config text whose values end or go on in an unusual way', () => {
    describe('When git and tsgit each list it', () => {
      it.each([
        { label: 'a backslash before CRLF', text: '[a]\n k = v \\\r\n w\n' },
        { label: 'a space, a backslash and the end of the text', text: '[a]\n k = a \\' },
        { label: 'a space, a backslash and an empty line', text: '[a]\n k = a \\\n\n' },
        { label: 'a NUL', text: '[a]\n k = a\0b\n' },
        { label: 'a NUL after a space', text: '[a]\n k = a \0b\n' },
        { label: 'a NUL alone', text: '[a]\n k = \0\n' },
        { label: 'no value before CRLF', text: '[a]\n k\r\n' },
      ])('Then both read the same value: $label', async ({ text }) => {
        // Arrange
        const configPath = path.join(pair.ours, '.git', 'config');
        await writeFile(configPath, text, 'utf8');
        const listed = runGitBytes(['config', '--file', configPath, '--list', '-z']);
        const [, value] = Buffer.from(listed).toString('utf8').replace(/\0$/, '').split('a.k');
        const sut = configGetAll;

        // Act
        const result = await sut(createNodeContext({ workDir: pair.ours }), { key: 'a.k' });

        // Assert
        expect(
          result.values.map((entry) => (entry.value === null ? '' : `\n${entry.value}`)),
        ).toEqual([value]);
      });

      it.each([
        { label: 'a CR after a key without a value', text: '[a]\n k\r' },
        { label: 'a CR after a backslash', text: '[a]\n k = v\\\r' },
        { label: 'a backslash in an open quote', text: '[a] k = "v\\' },
      ])('Then both refuse a text that ends with $label', async ({ text }) => {
        // Arrange
        const configPath = path.join(pair.ours, '.git', 'config');
        await writeFile(configPath, text, 'utf8');
        const git = tryRunGitWithExit(['config', '--file', configPath, '--list']);
        const sut = configGetAll;

        // Act
        try {
          await sut(createNodeContext({ workDir: pair.ours }), { key: 'a.k' });
          expect.unreachable('git refuses this text');
        } catch (error) {
          // Assert
          expect(git.stderr).toBe(`fatal: bad config line 2 in file ${configPath}\n`);
          expect((error as TsgitError).data).toMatchObject({ code: 'CONFIG_PARSE_ERROR', line: 2 });
        }
      });
    });
  });

  describe('Given twin configs whose section is removed or renamed', () => {
    describe.each([
      {
        verb: 'remove',
        args: ['--remove-section', 'a'],
        edit: (ctx: Context) => configRemoveSection(ctx, { name: 'a' }),
      },
      {
        verb: 'rename',
        args: ['--rename-section', 'a', 'n.w'],
        edit: (ctx: Context) => configRenameSectionCmd(ctx, { oldName: 'a', newName: 'n.w' }),
      },
    ])('When git and tsgit each $verb it', ({ args, edit: sut }) => {
      it.each([
        { label: 'a last header with no final newline', text: '\tk\n[a]' },
        { label: 'a last entry with no final newline', text: '[b]\n\ty = 1\r\n[a]\n\tk = v' },
        { label: 'a last section, kept, with no final newline', text: '[a]\n\tk = v\n[b]' },
        { label: 'an entry on the header line with no final newline', text: '\n[a] k = v' },
        { label: 'a CR before the header', text: '\r[a]\n\tk = v\n' },
      ])('Then the files are identical: $label', async ({ text }) => {
        // Arrange
        const peerConfigPath = path.join(pair.peer, '.git', 'config');
        const oursConfigPath = path.join(pair.ours, '.git', 'config');
        await writeFile(peerConfigPath, text, 'utf8');
        await writeFile(oursConfigPath, text, 'utf8');
        runGit(['config', '--file', peerConfigPath, ...args]);

        // Act
        await sut(createNodeContext({ workDir: pair.ours }));

        // Assert
        const result = await readFile(oursConfigPath, 'utf8');
        expect(result).toBe(await readFile(peerConfigPath, 'utf8'));
      });
    });
  });
});
