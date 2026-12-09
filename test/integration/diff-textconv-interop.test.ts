/**
 * Cross-tool interop — textconv driver transforms diff sides.
 *
 * Builds one shared repository with canonical git (deterministic dates, signing
 * off, isolated HOME so no global textconv driver engages). Configures trivial
 * portable textconv commands (`LC_ALL=C tr a-z A-Z` / `LC_ALL=C tr A-Z a-z`) in
 * repo-local `.gitattributes` and `.git/config`, then opens the same repo through
 * `createNodeContext` (which wires `NodeCommandRunner`).
 *
 * Reconstructed patches are compared byte-for-byte to live `git diff --textconv`
 * output. OIDs on the structured `DiffChange` are asserted unchanged.
 *
 * Isolation is load-bearing: `runGit` from interop-helpers scrubs all `GIT_*` env
 * vars, points `HOME` at a non-existent path, and sets `GIT_CONFIG_NOSYSTEM=1` —
 * no global/system/XDG git config engages.
 *
 * @proves
 *   surface:        diff.textconv
 *   bucket:         cross-tool-interop
 *   unique:         a textconv driver transforms both diff sides to git's own bytes while the structured change keeps its raw oids
 *   interopSurface: diff
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/index.js';
import { diff } from '../../src/application/commands/diff.js';
import type { StatTreeDiff, TreeDiff } from '../../src/domain/diff/index.js';
import type { TsgitError } from '../../src/domain/error.js';
import { reconstructPatch } from './diff-reconstruct.js';
import { GIT_AVAILABLE, git, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const SETUP_TIMEOUT = 60_000;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Ada',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
} as const;

const dateEnv = (epoch: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  ...IDENTITY,
  GIT_AUTHOR_DATE: `${epoch} +0000`,
  GIT_COMMITTER_DATE: `${epoch} +0000`,
});

/** Derive name-status-style strings from a TreeDiff or StatTreeDiff. */
const nameStatusFrom = (treeDiff: TreeDiff | StatTreeDiff): string[] =>
  treeDiff.changes.map((c) => {
    if (c.type === 'modify') return `M\t${c.path}`;
    if (c.type === 'add') return `A\t${c.newPath}`;
    if (c.type === 'delete') return `D\t${c.oldPath}`;
    if (c.type === 'rename') return `R100\t${c.oldPath}\t${c.newPath}`;
    if (c.type === 'copy') return `C100\t${c.oldPath}\t${c.newPath}`;
    return `T\t${c.path}`;
  });

/** Return the display path for a stat change. */
const statChangePath = (c: StatTreeDiff['changes'][number]): string => {
  if (c.type === 'rename' || c.type === 'copy') return c.newPath;
  if (c.type === 'add') return c.newPath;
  if (c.type === 'delete') return c.oldPath;
  return c.path;
};

/** True when both old and new modes are the same (add/delete have only one mode). */
const hasSameModes = (c: StatTreeDiff['changes'][number]): boolean => {
  if (c.type === 'add' || c.type === 'delete') return false;
  return c.oldMode === c.newMode;
};

/** Apply git's numstat omit rule: all-zero counts + same-mode changes are omitted. */
const numstatRowsFrom = (treeDiff: StatTreeDiff): string[] =>
  treeDiff.changes
    .filter((c) => !(c.added === 0 && c.deleted === 0 && !c.binary && hasSameModes(c)))
    .map((c) => {
      const p = statChangePath(c);
      if (c.binary) return `-\t-\t${p}`;
      return `${c.added}\t${c.deleted}\t${p}`;
    });

// --- Shared fixture repo ---

let dir = '';
let ctx: ReturnType<typeof createNodeContext>;

interface CommitPair {
  readonly from: string;
  readonly to: string;
}

let seedCommit: string;
let textconvModify: CommitPair;
let textconvAdd: CommitPair;
let namedUnconfigured: CommitPair;
let binaryMacro: CommitPair;
let textconvLineCountChange: CommitPair;

describe.skipIf(!GIT_AVAILABLE)('textconv diff interop', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-textconv-interop-')));
    runGit(['init', '-q', '-b', 'main', dir]);
    runGit(['-C', dir, 'config', 'user.name', 'Ada']);
    runGit(['-C', dir, 'config', 'user.email', 'ada@example.com']);

    let epoch = 1_700_030_000;
    const nextEpoch = (): number => (epoch += 1);

    const doCommit = (message: string): string => {
      runGit(['-C', dir, 'commit', '-q', '-m', message], { env: dateEnv(nextEpoch()) });
      return git(dir, 'rev-parse', 'HEAD').trim();
    };

    // Write portable textconv shell scripts (each reads from "$1" — the temp file git
    // passes as argv[1]). Using `tr` directly as command would fail because POSIX `tr`
    // reads stdin, not a filename argument.
    const upperScript = path.join(dir, '.git', 'textconv-upper.sh');
    const lowerScript = path.join(dir, '.git', 'textconv-lower.sh');
    // Appends an EXTRA line on top of the uppercase transform — the transformed line count
    // never matches the raw line count, so a numstat computed on the wrong
    // bytes is guaranteed to diverge from a numstat computed on the raw blob.
    const expandScript = path.join(dir, '.git', 'textconv-expand.sh');
    await writeFile(upperScript, '#!/bin/sh\nLC_ALL=C tr a-z A-Z < "$1"\n');
    await writeFile(lowerScript, '#!/bin/sh\nLC_ALL=C tr A-Z a-z < "$1"\n');
    await writeFile(expandScript, '#!/bin/sh\nLC_ALL=C tr a-z A-Z < "$1"\necho EXTRA\n');
    await chmod(upperScript, 0o755);
    await chmod(lowerScript, 0o755);
    await chmod(expandScript, 0o755);

    // Configure local diff drivers (repo-local .git/config — no global config engaged).
    runGit(['-C', dir, 'config', 'diff.upper.textconv', upperScript]);
    runGit(['-C', dir, 'config', 'diff.lower.textconv', lowerScript]);
    runGit(['-C', dir, 'config', 'diff.expand.textconv', expandScript]);

    // Seed commit — .gitattributes that assigns diff=upper to *.upper files,
    // diff=lower to *.lower files, diff=unconfigured to *.unk (T2 fallback),
    // diff=expand to *.expand files (T-LC, line-count-changing textconv), and
    // treats *.bin as binary (binary macro — T-BIN).
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.upper diff=upper\n*.lower diff=lower\n*.unk diff=unconfigured\n*.bin binary\n*.expand diff=expand\n',
    );
    await writeFile(path.join(dir, 'seed.upper'), 'hello world\n');
    git(dir, 'add', '.gitattributes', 'seed.upper');
    seedCommit = doCommit('seed: gitattributes + initial upper file');

    // T1: modify a .upper file — both sides transform through `upper` driver.
    await writeFile(path.join(dir, 'seed.upper'), 'hello there\n');
    git(dir, 'add', 'seed.upper');
    const c1 = doCommit('modify seed.upper');
    textconvModify = { from: seedCommit, to: c1 };

    // T-ADD: add a new .lower file — new side only transforms through `lower` driver.
    await writeFile(path.join(dir, 'new.lower'), 'HELLO LOWER\n');
    git(dir, 'add', 'new.lower');
    const c2 = doCommit('add new.lower');
    textconvAdd = { from: c1, to: c2 };

    // T2: modify a .unk file — `diff=unconfigured` has no `[diff "unconfigured"]`
    //     section, so git falls back to raw text diff.
    await writeFile(path.join(dir, 'plain.unk'), 'raw content\n');
    git(dir, 'add', 'plain.unk');
    doCommit('add plain.unk');
    await writeFile(path.join(dir, 'plain.unk'), 'raw content changed\n');
    git(dir, 'add', 'plain.unk');
    const c3 = doCommit('modify plain.unk');
    namedUnconfigured = { from: c2, to: c3 };

    // T-BIN: add then modify a .bin file — content with null bytes triggers binary
    // detection in both git (byte scanner) and tsgit's isBinary (hasNulInWindow).
    await writeFile(path.join(dir, 'data.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    git(dir, 'add', 'data.bin');
    const c4 = doCommit('add data.bin');
    await writeFile(path.join(dir, 'data.bin'), Buffer.from([0x00, 0x01, 0x02, 0x04]));
    git(dir, 'add', 'data.bin');
    const c5 = doCommit('modify data.bin');
    binaryMacro = { from: c4, to: c5 };

    // T-LC: modify a .expand file — the `expand` driver appends an extra line
    // on top of the uppercase transform. The new side's raw content also flips line 2's
    // case directly ('b' -> 'B'): once uppercased, that line is IDENTICAL on
    // both converted sides, so a numstat computed on the converted bytes
    // sees only the appended 'd' (1 insertion) while git's raw-byte numstat
    // sees line 2 as a real change too (2 insertions, 1 deletion) — the two
    // bases disagree on both count AND which lines moved, not just totals.
    await writeFile(path.join(dir, 'seed.expand'), 'a\nb\nc\n');
    git(dir, 'add', 'seed.expand');
    const c6 = doCommit('add seed.expand');
    await writeFile(path.join(dir, 'seed.expand'), 'a\nB\nc\nd\n');
    git(dir, 'add', 'seed.expand');
    const c7 = doCommit('modify seed.expand (raw vs converted line diff disagree)');
    textconvLineCountChange = { from: c6, to: c7 };

    ctx = createNodeContext({ workDir: dir });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // T1 — both-sides textconv transform
  describe('Given a modify change with diff=upper configured on both sides (T1)', () => {
    describe('When diff is called and patch is reconstructed', () => {
      it('Then the structured change is type modify', async () => {
        // Arrange
        const { from, to } = textconvModify;

        // Act
        const result = await diff(ctx, { from, to });

        // Assert
        expect(result.changes).toHaveLength(1);
        const change = result.changes[0];
        expect(change?.type).toBe('modify');
        if (change?.type !== 'modify') return;
        expect(change.path).toBe('seed.upper');
      });

      it('Then name-status matches git diff --name-status', async () => {
        // Arrange
        const { from, to } = textconvModify;
        const peer = git(dir, 'diff', '--no-ext-diff', '--name-status', from, to).trim();

        // Act
        const result = await diff(ctx, { from, to });
        const ours = nameStatusFrom(result).join('\n');

        // Assert
        expect(ours).toBe(peer);
      });

      it('Then reconstructed patch matches git diff --textconv byte-for-byte (T1)', async () => {
        // Arrange
        const { from, to } = textconvModify;
        const peer = git(dir, 'diff', '--no-ext-diff', '--textconv', '--no-color', from, to);

        // Act
        const treeDiff = await diff(ctx, { from, to });
        const result = await reconstructPatch(ctx, treeDiff);

        // Assert — textconv-transformed content matches
        expect(result).toBe(peer);
      });

      it('Then numstat matches git diff --numstat (T1n)', async () => {
        // Arrange
        const { from, to } = textconvModify;
        const peer = git(dir, 'diff', '--no-ext-diff', '--numstat', from, to).trim();

        // Act
        const result = await diff(ctx, { from, to, withStat: true });
        const ours = numstatRowsFrom(result).join('\n');

        // Assert
        expect(ours).toBe(peer);
      });

      it('Then DiffChange OIDs are the raw tree OIDs — not from textconv output', async () => {
        // Arrange — parse raw OIDs from git diff --raw --abbrev=40 output
        // format: `:<old mode> <new mode> <old sha> <new sha> <status>\t<path>`
        const { from, to } = textconvModify;
        const rawLine = git(dir, 'diff', '--no-ext-diff', '--raw', '--abbrev=40', from, to)
          .trim()
          .split('\n')[0];
        const rawMatch = rawLine?.match(/^:\d+ \d+ ([0-9a-f]{40}) ([0-9a-f]{40})/);
        const rawOldOid = rawMatch?.[1] ?? '';
        const rawNewOid = rawMatch?.[2] ?? '';

        // Act
        const result = await diff(ctx, { from, to });
        const change = result.changes[0];

        // Assert — OIDs are untouched tree OIDs (non-empty 40-char hashes)
        expect(change?.type).toBe('modify');
        if (change?.type !== 'modify') return;
        expect(rawOldOid).toMatch(/^[0-9a-f]{40}$/);
        expect(rawNewOid).toMatch(/^[0-9a-f]{40}$/);
        expect(change.oldId).toBe(rawOldOid);
        expect(change.newId).toBe(rawNewOid);
      });
    });
  });

  // T-ADD — add side only
  describe('Given an add change with diff=lower configured (T-ADD)', () => {
    describe('When diff is called and patch is reconstructed', () => {
      it('Then reconstructed patch matches git diff --textconv byte-for-byte', async () => {
        // Arrange
        const { from, to } = textconvAdd;
        const peer = git(dir, 'diff', '--no-ext-diff', '--textconv', '--no-color', from, to);

        // Act
        const treeDiff = await diff(ctx, { from, to });
        const result = await reconstructPatch(ctx, treeDiff);

        // Assert — new side textconv-transformed (uppercase → lowercase)
        expect(result).toBe(peer);
      });

      it('Then numstat counts the transformed lines', async () => {
        // Arrange
        const { from, to } = textconvAdd;
        const peer = git(dir, 'diff', '--no-ext-diff', '--numstat', from, to).trim();

        // Act
        const result = await diff(ctx, { from, to, withStat: true });
        const ours = numstatRowsFrom(result).join('\n');

        // Assert
        expect(ours).toBe(peer);
      });
    });
  });

  // T2 — named-but-unconfigured driver falls back to raw diff
  describe('Given a modify change with diff=unconfigured (no driver section, T2)', () => {
    describe('When diff is called and patch is reconstructed', () => {
      it('Then reconstructed patch matches git diff --no-ext-diff (raw fallback)', async () => {
        // Arrange
        const { from, to } = namedUnconfigured;
        const peer = git(dir, 'diff', '--no-ext-diff', '--no-color', from, to);

        // Act
        const treeDiff = await diff(ctx, { from, to });
        const result = await reconstructPatch(ctx, treeDiff);

        // Assert — raw bytes used (no textconv transform)
        expect(result).toBe(peer);
      });
    });
  });

  // T5 — committed-byte rawness: textconv transforms display only; the stored blob is raw
  describe('Given a .upper file with diff=upper configured (T5 committed-byte rawness)', () => {
    describe('When the blob OID is read directly from git cat-file', () => {
      it('Then the committed bytes are raw (textconv never writes back to the object store)', () => {
        // Arrange — textconvModify uses seed.upper which was committed as lowercase
        const { to } = textconvModify;

        // Act — read the committed blob bytes directly (no diff, no textconv)
        const raw = git(dir, 'cat-file', '-p', `${to}:seed.upper`);

        // Assert — the object store holds lowercase (raw) content, not the uppercase display form
        expect(raw).toBe('hello there\n');
      });
    });

    describe('When the DiffChange old OID is dereferenced via cat-file', () => {
      it('Then the old committed bytes are raw', async () => {
        // Arrange
        const { from, to } = textconvModify;

        // Act
        const treeDiff = await diff(ctx, { from, to });
        const change = treeDiff.changes[0];
        if (change?.type !== 'modify') return;
        const rawOld = git(dir, 'cat-file', '-p', change.oldId);
        const rawNew = git(dir, 'cat-file', '-p', change.newId);

        // Assert — OIDs point to raw blobs (lowercase), not textconv output
        expect(rawOld).toBe('hello world\n');
        expect(rawNew).toBe('hello there\n');
      });
    });
  });

  // T-BIN — binary macro ⇒ no diff output (Binary files differ) and no textconv
  describe('Given a .bin file marked with the binary macro in .gitattributes (T-BIN)', () => {
    describe('When diff is called and patch is reconstructed', () => {
      it('Then git diff shows Binary files differ (binary macro suppresses diff)', () => {
        // Arrange — verify peer git produces no textual diff for binary files
        const { from, to } = binaryMacro;
        const peer = git(dir, 'diff', '--no-ext-diff', '--no-color', from, to);

        // Assert — peer output contains the binary sentinel, no text diff
        expect(peer).toContain('Binary files');
      });

      it('Then reconstructed patch matches git diff output for binary change (T-BIN)', async () => {
        // Arrange
        const { from, to } = binaryMacro;
        const peer = git(dir, 'diff', '--no-ext-diff', '--no-color', from, to);

        // Act
        const treeDiff = await diff(ctx, { from, to });
        const result = await reconstructPatch(ctx, treeDiff);

        // Assert — both produce the same binary sentinel line
        expect(result).toBe(peer);
      });
    });
  });

  // T-LC — a textconv whose output has a DIFFERENT line count than the raw
  // blob: numstat must still match git's raw-byte count, never the
  // transformed one.
  describe('Given a modify change whose textconv driver changes the line count (T-LC)', () => {
    describe('When diff is called with withStat: true', () => {
      it('Then numstat matches git diff --numstat (raw line count, not the textconv-expanded one)', async () => {
        // Arrange
        const { from, to } = textconvLineCountChange;
        const peer = git(dir, 'diff', '--no-ext-diff', '--numstat', from, to).trim();

        // Act
        const result = await diff(ctx, { from, to, withStat: true });
        const ours = numstatRowsFrom(result).join('\n');

        // Assert
        expect(ours).toBe(peer);
      });
    });

    describe('When diff is called for the patch body', () => {
      it('Then the reconstructed patch still shows the textconv-expanded (EXTRA-line) content', async () => {
        // Arrange
        const { from, to } = textconvLineCountChange;
        const peer = git(dir, 'diff', '--no-ext-diff', '--textconv', '--no-color', from, to);

        // Act
        const treeDiff = await diff(ctx, { from, to });
        const result = await reconstructPatch(ctx, treeDiff);

        // Assert — patch hunk still reflects the textconv OUTPUT, only the
        // numstat surface above is pinned to the raw bytes
        expect(result).toBe(peer);
        expect(peer).toContain('EXTRA');
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('textconv driver that cannot run', () => {
  let failDir = '';
  let failCtx: ReturnType<typeof createNodeContext>;
  let from = '';
  let to = '';

  beforeAll(async () => {
    failDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-textconv-fail-')));
    runGit(['init', '-q', '-b', 'main', failDir]);
    await writeFile(path.join(failDir, '.gitattributes'), '*.x diff=t\n');
    await writeFile(path.join(failDir, 'f.x'), 'a b\n');
    await writeFile(path.join(failDir, 'g.x'), 'q\n');
    runGit(['-C', failDir, 'add', '.']);
    runGit(['-C', failDir, 'commit', '-q', '-m', 'c'], { env: dateEnv(1_700_040_000) });
    await writeFile(path.join(failDir, 'f.x'), 'a  b\n');
    await writeFile(path.join(failDir, 'g.x'), 'r\n');
    runGit(['-C', failDir, 'commit', '-q', '-a', '-m', 'd'], { env: dateEnv(1_700_040_001) });
    from = git(failDir, 'rev-parse', 'HEAD~1').trim();
    to = git(failDir, 'rev-parse', 'HEAD').trim();
    failCtx = createNodeContext({ workDir: failDir });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(failDir, { recursive: true, force: true });
  });

  const failure = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
    } catch (error) {
      return (error as TsgitError).data;
    }
    return undefined;
  };

  describe.each([
    { label: 'empty', command: '', expected: { code: 'TEXTCONV_FAILED', command: '' } },
    {
      label: 'failing',
      command: 'false',
      expected: { code: 'TEXTCONV_FAILED', command: 'false', exitCode: 1 },
    },
  ])('Given a $label diff.t.textconv command', ({ command, expected }) => {
    beforeAll(() => {
      runGit(['-C', failDir, 'config', 'diff.t.textconv', command]);
    });

    describe('When diff counts it withStat under ignoreWhitespace', () => {
      it('Then numstat matches git diff --numstat -w, which never runs textconv', async () => {
        // Arrange
        const peer = git(failDir, 'diff', '--no-ext-diff', '--numstat', '-w', from, to).trim();

        // Act
        const result = await diff(failCtx, { from, to, withStat: true, ignoreWhitespace: 'all' });

        // Assert
        expect(numstatRowsFrom(result).join('\n')).toBe(peer);
      });
    });

    describe('When diff drops whitespace-only changes without stat', () => {
      it('Then it dies like git diff --name-only -w', async () => {
        // Arrange
        const peer = tryRunGitWithExit(['-C', failDir, 'diff', '--name-only', '-w', from, to]);

        // Act
        const result = await failure(() => diff(failCtx, { from, to, ignoreWhitespace: 'all' }));

        // Assert
        expect(peer.exitCode).toBe(128);
        expect(peer.stderr).toContain('fatal: unable to read files to diff');
        expect(result).toEqual(expected);
      });
    });

    describe('When the patch is rendered', () => {
      it('Then it dies like git diff', async () => {
        // Arrange
        const peer = tryRunGitWithExit(['-C', failDir, 'diff', '--no-ext-diff', from, to]);

        // Act
        const result = await failure(async () =>
          reconstructPatch(failCtx, await diff(failCtx, { from, to })),
        );

        // Assert
        expect(peer.exitCode).toBe(128);
        expect(result).toEqual(expected);
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('textconv driver under a repository path holding a space', () => {
  let scratch = '';
  let spaced = '';
  let spacedCtx: ReturnType<typeof createNodeContext>;
  let script = '';
  let records = '';
  let edit: CommitPair;
  let rename: CommitPair;

  const commit = (message: string, epoch: number): string => {
    runGit(['-C', spaced, 'commit', '-q', '-a', '-m', message], { env: dateEnv(epoch) });
    return git(spaced, 'rev-parse', 'HEAD').trim();
  };

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-textconv-space-')));
    spaced = path.join(scratch, 'a repo');
    script = path.join(scratch, 'record.sh');
    records = path.join(scratch, 'records');
    await writeFile(
      script,
      [
        '#!/bin/sh',
        'echo "argc=$# base=$(basename "$1") exists=$(test -f "$1" && echo y || echo n)" >> "$RECORDS"',
        'cat "$1"',
        '',
      ].join('\n'),
    );
    await chmod(script, 0o755);
    runGit(['init', '-q', '-b', 'main', spaced]);
    runGit(['-C', spaced, 'config', 'diff.rec.textconv', `RECORDS=${records} ${script}`]);
    await writeFile(path.join(spaced, '.gitattributes'), '*.txt diff=rec\n');
    await mkdir(path.join(spaced, 'd'));
    await writeFile(path.join(spaced, 'd', 'f.txt'), 'one\n');
    await writeFile(path.join(spaced, 'old.txt'), 'l1\nl2\nl3\nl4\nl5\nl6\n');
    runGit(['-C', spaced, 'add', '.']);
    const base = commit('base', 1_700_050_000);
    await writeFile(path.join(spaced, 'd', 'f.txt'), 'two\n');
    const edited = commit('edit', 1_700_050_001);
    edit = { from: base, to: edited };
    runGit(['-C', spaced, 'mv', 'old.txt', 'new.txt']);
    await writeFile(path.join(spaced, 'new.txt'), 'l1\nl2\nl3\nl4\nl5\nl6x\n');
    runGit(['-C', spaced, 'add', '.']);
    rename = { from: edited, to: commit('rename', 1_700_050_002) };
    spacedCtx = createNodeContext({ workDir: spaced });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  /** What the driver saw on each run, one line per side, in run order. */
  const recordedBy = async (run: () => Promise<unknown>): Promise<ReadonlyArray<string>> => {
    await rm(records, { force: true });
    await run();
    return (await readFile(records, 'utf8')).split('\n').filter((line) => line !== '');
  };

  const renderedPatch = async (from: string, to: string): Promise<string> =>
    reconstructPatch(spacedCtx, await diff(spacedCtx, { from, to, recursive: true }));

  describe.each([
    { label: 'an edit of a nested file', pair: () => edit, seen: 2 },
    { label: 'a rename with an edit', pair: () => rename, seen: 2 },
  ])('Given $label and a driver recording its argv', ({ pair, seen }) => {
    describe('When both tools diff the commits', () => {
      it('Then the driver sees one existing file named after the side basename, as under git', async () => {
        // Arrange
        const { from, to } = pair();
        const sut = renderedPatch;

        // Act
        const ours = await recordedBy(() => sut(from, to));
        const peer = await recordedBy(async () =>
          git(spaced, 'diff', '--no-ext-diff', '--textconv', from, to),
        );

        // Assert
        expect(peer).toHaveLength(seen);
        expect([...ours].sort()).toEqual([...peer].sort());
        expect(peer.every((line) => line.startsWith('argc=1 ') && line.endsWith('exists=y'))).toBe(
          true,
        );
      });
    });
  });

  describe('Given a cat driver', () => {
    beforeAll(() => {
      runGit(['-C', spaced, 'config', 'diff.rec.textconv', 'cat']);
    });

    describe('When both tools diff the edit', () => {
      it('Then the patch is git diff --textconv byte-for-byte', async () => {
        // Arrange
        const { from, to } = edit;
        const peer = git(spaced, 'diff', '--no-ext-diff', '--textconv', '--no-color', from, to);

        // Act
        const result = await reconstructPatch(
          spacedCtx,
          await diff(spacedCtx, { from, to, recursive: true }),
        );

        // Assert
        expect(peer).toContain('-one\n+two\n');
        expect(result).toBe(peer);
      });

      it('Then ignoring whitespace keeps the change git keeps', async () => {
        // Arrange
        const { from, to } = edit;
        const peer = git(spaced, 'diff', '--no-ext-diff', '--name-only', '-w', from, to).trim();

        // Act
        const result = await diff(spacedCtx, {
          from,
          to,
          recursive: true,
          ignoreWhitespace: 'all',
        });

        // Assert
        expect(peer).toBe('d/f.txt');
        expect(nameStatusFrom(result)).toEqual(['M\td/f.txt']);
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('textconv driver that leaves a file beside its input', () => {
  let scratch = '';
  let besideCtx: ReturnType<typeof createNodeContext>;
  let range: CommitPair;

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-textconv-beside-')));
    runGit(['init', '-q', '-b', 'main', scratch]);
    await writeFile(path.join(scratch, '.gitattributes'), '*.txt diff=beside\n');
    await writeFile(path.join(scratch, 'f.txt'), 'one\n');
    runGit(['-C', scratch, 'add', '.']);
    runGit(['-C', scratch, 'commit', '-q', '-m', 'a'], { env: dateEnv(1_700_060_000) });
    await writeFile(path.join(scratch, 'f.txt'), 'two\n');
    runGit(['-C', scratch, 'commit', '-q', '-a', '-m', 'b'], { env: dateEnv(1_700_060_001) });
    range = {
      from: git(scratch, 'rev-parse', 'HEAD~1').trim(),
      to: git(scratch, 'rev-parse', 'HEAD').trim(),
    };
    runGit([
      '-C',
      scratch,
      'config',
      'diff.beside.textconv',
      'f() { touch "$(dirname "$1")/extra"; tr a-z A-Z < "$1"; }; f',
    ]);
    besideCtx = createNodeContext({ workDir: scratch });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  describe('Given a driver that writes a file next to its input', () => {
    describe('When both tools diff the edit', () => {
      it('Then git carries on and the patch is git diff --textconv byte-for-byte', async () => {
        // Arrange
        const { from, to } = range;
        const peer = tryRunGitWithExit([
          '-C',
          scratch,
          'diff',
          '--textconv',
          '--no-color',
          from,
          to,
        ]);
        const sut = besideCtx;

        // Act
        const result = await reconstructPatch(sut, await diff(sut, { from, to }));

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(peer.stdout).toContain('-ONE\n+TWO\n');
        expect(result).toBe(peer.stdout);
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('textconv command that is a shell builtin', () => {
  let scratch = '';
  let builtinCtx: ReturnType<typeof createNodeContext>;
  let range: CommitPair;

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-textconv-builtin-')));
    runGit(['init', '-q', '-b', 'main', scratch]);
    await writeFile(path.join(scratch, '.gitattributes'), '*.txt diff=builtin\n');
    await writeFile(path.join(scratch, 'f.txt'), 'one\n');
    runGit(['-C', scratch, 'add', '.']);
    runGit(['-C', scratch, 'commit', '-q', '-m', 'a'], { env: dateEnv(1_700_070_000) });
    await writeFile(path.join(scratch, 'f.txt'), 'two\n');
    runGit(['-C', scratch, 'commit', '-q', '-a', '-m', 'b'], { env: dateEnv(1_700_070_001) });
    range = {
      from: git(scratch, 'rev-parse', 'HEAD~1').trim(),
      to: git(scratch, 'rev-parse', 'HEAD').trim(),
    };
    builtinCtx = createNodeContext({ workDir: scratch });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  const patchOf = async (): Promise<string> =>
    reconstructPatch(builtinCtx, await diff(builtinCtx, range));

  describe('Given the bare builtin ":", which git execs directly and cannot find', () => {
    describe('When both tools diff the edit', () => {
      it('Then both die over a driver that cannot run', async () => {
        // Arrange
        runGit(['-C', scratch, 'config', 'diff.builtin.textconv', ':']);
        const sut = patchOf;

        // Act
        const peer = tryRunGitWithExit(['-C', scratch, 'diff', range.from, range.to]);
        const error = await sut().then(
          () => undefined,
          (e: unknown) => (e as TsgitError).data,
        );

        // Assert
        expect(peer.exitCode).toBe(128);
        expect(peer.stderr).toContain('error: cannot run :');
        expect(error).toEqual({ code: 'TEXTCONV_FAILED', command: ':', exitCode: 127 });
      });
    });
  });

  describe('Given the builtin with an argument, which holds whitespace and so runs through sh', () => {
    describe('When both tools diff the edit', () => {
      it('Then the builtin runs and neither tool refuses the driver', async () => {
        // Arrange
        runGit(['-C', scratch, 'config', 'diff.builtin.textconv', ': x']);
        const sut = patchOf;

        // Act
        const peer = tryRunGitWithExit(['-C', scratch, 'diff', '--no-color', range.from, range.to]);
        const result = await sut().then(
          () => 'ran',
          (e: unknown) => (e as TsgitError).data,
        );

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(result).toBe('ran');
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('textconv script without a shebang line', () => {
  let scratch = '';
  let scriptCtx: ReturnType<typeof createNodeContext>;
  let range: CommitPair;

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-textconv-no-shebang-')));
    runGit(['init', '-q', '-b', 'main', scratch]);
    const script = path.join(scratch, 'upper-script');
    await writeFile(script, 'LC_ALL=C tr a-z A-Z < "$1"\n');
    await chmod(script, 0o755);
    await writeFile(path.join(scratch, '.gitattributes'), '*.txt diff=sb\n');
    runGit(['-C', scratch, 'config', 'diff.sb.textconv', script]);
    await writeFile(path.join(scratch, 'f.txt'), 'one\n');
    runGit(['-C', scratch, 'add', '.']);
    runGit(['-C', scratch, 'commit', '-q', '-m', 'a'], { env: dateEnv(1_700_080_000) });
    await writeFile(path.join(scratch, 'f.txt'), 'two\n');
    runGit(['-C', scratch, 'commit', '-q', '-a', '-m', 'b'], { env: dateEnv(1_700_080_001) });
    range = {
      from: git(scratch, 'rev-parse', 'HEAD~1').trim(),
      to: git(scratch, 'rev-parse', 'HEAD').trim(),
    };
    scriptCtx = createNodeContext({ workDir: scratch });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  describe('Given an executable driver with no shebang', () => {
    describe('When both tools diff the edit', () => {
      it('Then both run it through sh and the patch is git diff --textconv byte-for-byte', async () => {
        // Arrange
        const { from, to } = range;
        const peer = tryRunGitWithExit([
          '-C',
          scratch,
          'diff',
          '--no-ext-diff',
          '--textconv',
          '--no-color',
          from,
          to,
        ]);
        const sut = scriptCtx;

        // Act
        const result = await reconstructPatch(sut, await diff(sut, { from, to }));

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(peer.stdout).toContain('-ONE\n+TWO\n');
        expect(result).toBe(peer.stdout);
      });
    });
  });
});
