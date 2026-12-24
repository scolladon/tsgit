/**
 * Cross-tool interop — diff/binary attribute binary-vs-text override.
 *
 * Builds one shared repository with canonical git (deterministic dates, signing
 * off, isolated HOME so no global config engages). Exercises:
 *   B1  - `-diff` (unset) forces binary on a text file
 *   Bn  - unset restored: removing -diff restores text detection
 *   Ba  - `-diff` on an add (new file only)
 *   Bd  - `-diff` on a delete (old file only)
 *   Bmacro - `binary` macro attribute is equivalent to `-diff -merge -crlf -...`
 *   T2  - `diff=named` driver with no [diff "named"] config → raw text (no override)
 *   T2n - same named driver, but -diff in .gitattributes → binary override
 *   N1  - `diff` (bare, force text) on a NUL-bearing file: numstat counts lines
 *   N3  - `diff=up` + textconv configured + raw is text: patch=text, numstat=text
 *   N3s - `diff=up` + textconv configured + raw has NUL: patch=text, numstat=binary
 *   N4  - `diff=up` + textconv configured + raw text → both text
 *   R   - rename with -diff: binary override applies to the renamed path
 *
 * numstat parity is verified against live `git diff --numstat`.
 *
 * A second set of rows sets `diff.default.binary`, which decides for every path
 * that no known driver claims: numstat, `-w` and rename scoring.
 *
 * Isolation is load-bearing: `runGit` scrubs all `GIT_*` env vars, points `HOME`
 * at a non-existent path, and sets `GIT_CONFIG_NOSYSTEM=1`.
 *
 * @proves
 *   surface:        diff.attributes
 *   bucket:         cross-tool-interop
 *   unique:         the -diff and binary attributes decide binary-vs-text classification exactly as git's own numstat does
 *   interopSurface: diff
 */
import { appendFile, chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/index.js';
import { diff } from '../../src/application/commands/diff.js';
import { materialisePatchFiles } from '../../src/application/primitives/materialise-patch-files.js';
import { primaryPath } from '../../src/domain/diff/change-path.js';
import type { DiffChangeType, StatDiffChange, StatTreeDiff } from '../../src/domain/diff/index.js';
import { renderPatch, toSimilarityPercent } from '../../src/domain/diff/index.js';
import { GIT_AVAILABLE, git, runGit, runGitEnv } from './interop-helpers.js';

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

/** Path key per change type, matching git's numstat path column. */
const changePath = (c: StatDiffChange): string =>
  c.type === 'rename' || c.type === 'copy'
    ? c.newPath
    : c.type === 'add'
      ? c.newPath
      : c.type === 'delete'
        ? c.oldPath
        : c.path;

/** Restrict numstat lines to the fixture's own path (multi-file commits only). */
const filterByPath = (lines: string[], pathFilter: string | undefined): string[] =>
  pathFilter === undefined ? lines : lines.filter((l) => l.includes(pathFilter));

/** Derive numstat rows from a StatTreeDiff matching git's output format. */
const numstatRowsFrom = (treeDiff: StatTreeDiff): string[] =>
  treeDiff.changes.map((c) =>
    c.binary ? `-\t-\t${changePath(c)}` : `${c.added}\t${c.deleted}\t${changePath(c)}`,
  );

// --- Shared fixture repo ---

let dir = '';
let ctx: ReturnType<typeof createNodeContext>;

interface CommitPair {
  readonly from: string;
  readonly to: string;
}

let b1ForceBinary: CommitPair;
let b1LongLineForceBinary: CommitPair;
let bnRestoredText: CommitPair;
let baForceBinaryAdd: CommitPair;
let bdForceBinaryDelete: CommitPair;
let bMacro: CommitPair;
let t2Named: CommitPair;
let t2nNamedForceBinary: CommitPair;
let n1ForceText: CommitPair;
let n3TextconvText: CommitPair;
let n3sTextconvNul: CommitPair;
let n4TextconvBoth: CommitPair;
let rRenameForceBinary: CommitPair;
let t3DriverBinaryTristate: CommitPair;
let dSeriesPair: CommitPair;
let emptyForcedAdd: CommitPair;
let emptyForcedDelete: CommitPair;

describe.skipIf(!GIT_AVAILABLE)('diff-attr binary-vs-text override interop', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-diff-attr-binary-interop-')));
    runGit(['init', '-q', '-b', 'main', dir]);
    runGit(['-C', dir, 'config', 'user.name', 'Ada']);
    runGit(['-C', dir, 'config', 'user.email', 'ada@example.com']);

    let epoch = 1_700_040_000;
    const nextEpoch = (): number => (epoch += 1);

    const doCommit = (message: string): string => {
      runGit(['-C', dir, 'commit', '-q', '-m', message], { env: dateEnv(nextEpoch()) });
      return git(dir, 'rev-parse', 'HEAD').trim();
    };

    // Portable NUL-stripping + upper textconv script
    const upperScript = path.join(dir, '.git', 'textconv-upper.sh');
    await writeFile(upperScript, '#!/bin/sh\nLC_ALL=C tr -d "\\0" < "$1" | LC_ALL=C tr a-z A-Z\n');
    await chmod(upperScript, 0o755);
    runGit(['-C', dir, 'config', 'diff.up.textconv', upperScript]);

    // Seed: .gitattributes with -diff for *.forced; bare diff for *.text;
    //       diff=up for *.up; binary macro for *.bin; diff=ghost for *.ghost (unconfigured)
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.forced -diff\n*.text diff\n*.up diff=up\n*.bin binary\n*.ghost diff=ghost\n',
    );
    await writeFile(path.join(dir, 'seed.txt'), 'initial\n');
    git(dir, 'add', '.gitattributes', 'seed.txt');
    doCommit('seed: gitattributes + initial file');

    // B1 — -diff forces binary on a text file modify
    await writeFile(path.join(dir, 'file.forced'), 'old text content\n');
    git(dir, 'add', 'file.forced');
    const b1base = doCommit('add file.forced');
    await writeFile(path.join(dir, 'file.forced'), 'new text content\n');
    git(dir, 'add', 'file.forced');
    const b1head = doCommit('modify file.forced');
    b1ForceBinary = { from: b1base, to: b1head };

    // C8 control — -diff still forces binary on a NUL-free single line over
    // MAX_LINE_BYTES, proving the override takes exact priority over the content
    // sniff regardless of whether the line-length cap itself decides isBinary.
    await writeFile(path.join(dir, 'longline.forced'), `${'a'.repeat(70_000)}\n`);
    git(dir, 'add', 'longline.forced');
    const b1LongBase = doCommit('add longline.forced');
    await writeFile(path.join(dir, 'longline.forced'), `${'a'.repeat(69_999)}b\n`);
    git(dir, 'add', 'longline.forced');
    const b1LongHead = doCommit('modify longline.forced');
    b1LongLineForceBinary = { from: b1LongBase, to: b1LongHead };

    // Bn — remove -diff from .gitattributes, restoring text detection
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.text diff\n*.up diff=up\n*.bin binary\n*.ghost diff=ghost\n',
    );
    git(dir, 'add', '.gitattributes');
    await writeFile(path.join(dir, 'file.forced'), 'restored text content\n');
    git(dir, 'add', 'file.forced');
    const bnhead = doCommit('restore text detection for file.forced');
    bnRestoredText = { from: b1head, to: bnhead };

    // Ba — restore -diff + add a new *.forced file
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.forced -diff\n*.text diff\n*.up diff=up\n*.bin binary\n*.ghost diff=ghost\n',
    );
    git(dir, 'add', '.gitattributes');
    await writeFile(path.join(dir, 'new.forced'), 'brand new forced binary\n');
    git(dir, 'add', 'new.forced');
    const bahead = doCommit('add new.forced with -diff');
    baForceBinaryAdd = { from: bnhead, to: bahead };

    // Bd — -diff on a delete
    git(dir, 'rm', '-q', 'new.forced');
    const bdhead = doCommit('delete new.forced with -diff');
    bdForceBinaryDelete = { from: bahead, to: bdhead };

    // Bmacro — binary macro on *.bin
    await writeFile(path.join(dir, 'data.bin'), Buffer.from([0x41, 0x42, 0x43, 0x44])); // "ABCD"
    git(dir, 'add', 'data.bin');
    const bmbase = doCommit('add data.bin binary');
    await writeFile(path.join(dir, 'data.bin'), Buffer.from([0x41, 0x42, 0x43, 0x45])); // "ABCE"
    git(dir, 'add', 'data.bin');
    const bmhead = doCommit('modify data.bin binary');
    bMacro = { from: bmbase, to: bmhead };

    // T2 — diff=ghost (named driver, no [diff "ghost"] config) → raw text
    await writeFile(path.join(dir, 'file.ghost'), 'ghost old\n');
    git(dir, 'add', 'file.ghost');
    const t2base = doCommit('add file.ghost with diff=ghost');
    await writeFile(path.join(dir, 'file.ghost'), 'ghost new\n');
    git(dir, 'add', 'file.ghost');
    const t2head = doCommit('modify file.ghost');
    t2Named = { from: t2base, to: t2head };

    // T2n — change .gitattributes so *.ghost gets -diff too
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.forced -diff\n*.text diff\n*.up diff=up\n*.bin binary\n*.ghost -diff\n',
    );
    git(dir, 'add', '.gitattributes');
    await writeFile(path.join(dir, 'file.ghost'), 'ghost forced binary\n');
    git(dir, 'add', 'file.ghost');
    const t2nhead = doCommit('force binary on file.ghost with -diff');
    t2nNamedForceBinary = { from: t2head, to: t2nhead };

    // N1 — bare diff (force text) on NUL-bearing file
    await writeFile(path.join(dir, 'file.text'), Buffer.from([0x61, 0x0a])); // "a\n"
    git(dir, 'add', 'file.text');
    const n1base = doCommit('add file.text with bare diff attribute');
    await writeFile(path.join(dir, 'file.text'), Buffer.from([0x62, 0x00, 0x0a])); // "b\0\n" NUL
    git(dir, 'add', 'file.text');
    const n1head = doCommit('modify file.text to have NUL with diff=text');
    n1ForceText = { from: n1base, to: n1head };

    // N3 — diff=up textconv configured + raw text (no NUL): patch=text, numstat=text
    await writeFile(path.join(dir, 'plain.up'), 'hello world\n');
    git(dir, 'add', 'plain.up');
    const n3base = doCommit('add plain.up');
    await writeFile(path.join(dir, 'plain.up'), 'hello there\n');
    git(dir, 'add', 'plain.up');
    const n3head = doCommit('modify plain.up textconv no NUL');
    n3TextconvText = { from: n3base, to: n3head };

    // N3s — diff=up textconv configured + raw HAS NUL: patch=text (textconv ran), numstat=binary
    await writeFile(
      path.join(dir, 'nul.up'),
      Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x0a]),
    ); // "hello\0\n"
    git(dir, 'add', 'nul.up');
    const n3sbase = doCommit('add nul.up raw-NUL');
    await writeFile(
      path.join(dir, 'nul.up'),
      Buffer.from([0x77, 0x6f, 0x72, 0x6c, 0x64, 0x00, 0x0a]),
    ); // "world\0\n"
    git(dir, 'add', 'nul.up');
    const n3shead = doCommit('modify nul.up raw-NUL');
    n3sTextconvNul = { from: n3sbase, to: n3shead };

    // N4 — diff=up textconv + raw text (no NUL) both sides: both text
    await writeFile(path.join(dir, 'other.up'), 'line one\nline two\n');
    git(dir, 'add', 'other.up');
    const n4base = doCommit('add other.up');
    await writeFile(path.join(dir, 'other.up'), 'line one\nline three\n');
    git(dir, 'add', 'other.up');
    const n4head = doCommit('modify other.up');
    n4TextconvBoth = { from: n4base, to: n4head };

    // R — rename with -diff attribute (from the commit just before the rename)
    git(dir, 'mv', 'file.forced', 'renamed.forced');
    const rhead = doCommit('rename file.forced to renamed.forced with -diff');
    // Use the commit immediately before the rename as `from` so file.forced content is identical
    const rbase = git(dir, 'rev-parse', 'HEAD~1').trim();
    rRenameForceBinary = { from: rbase, to: rhead };

    // T3 — diff.<driver>.binary tristate: `binary = true` then `--add binary
    // = auto` (last config VALUE wins) on a genuinely text CRLF-bearing
    // rename pair. Resolving to the FIRST value (stuck on forced binary)
    // instead of the last drops both numstat (real counts vs `-\t-`) and
    // the rename similarity score (git 2.55.0: R066 with the auto override
    // in effect, R050 if still forced binary).
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.forced -diff\n*.text diff\n*.up diff=up\n*.bin binary\n*.ghost -diff\n*.rt diff=rt\n',
    );
    git(dir, 'add', '.gitattributes');
    git(dir, 'config', '--add', 'diff.rt.binary', 'true');
    git(dir, 'config', '--add', 'diff.rt.binary', 'auto');
    await writeFile(path.join(dir, 'old.rt'), 'A\r\nB\r\n');
    git(dir, 'add', 'old.rt');
    const t3base = doCommit('add old.rt with diff=rt');
    git(dir, 'rm', '-q', 'old.rt');
    await writeFile(path.join(dir, 'new.rt'), 'A\nB\r\n');
    git(dir, 'add', 'new.rt');
    const t3head = doCommit('rename old.rt to new.rt with diff=rt');
    t3DriverBinaryTristate = { from: t3base, to: t3head };

    // D1-D4 — diff.<driver>.binary EXPLICITLY true/false, crossed with
    // textconv configured/absent, pinned against live git 2.55.0 (see the
    // probe matrix in the review notes):
    //   D1 binary=true,  no textconv: numstat AND patch are both forced
    //      binary, even over genuinely text (NUL-free) content.
    //   D2 binary=true,  textconv:    numstat stays forced binary, but the
    //      patch renders as TEXT — textconv's own output is always clean.
    //   D3 binary=false, no textconv: numstat AND patch are both forced
    //      TEXT, even over a raw NUL-bearing blob.
    //   D4 binary=false, textconv:    same — forced text on both surfaces.
    await writeFile(
      path.join(dir, '.gitattributes'),
      '*.forced -diff\n*.text diff\n*.up diff=up\n*.bin binary\n*.ghost -diff\n*.rt diff=rt\n*.d1 diff=d1\n*.d2 diff=d2\n*.d3 diff=d3\n*.d4 diff=d4\n',
    );
    git(dir, 'add', '.gitattributes');
    git(dir, 'config', 'diff.d1.binary', 'true');
    git(dir, 'config', 'diff.d2.binary', 'true');
    git(dir, 'config', 'diff.d2.textconv', upperScript);
    git(dir, 'config', 'diff.d3.binary', 'false');
    git(dir, 'config', 'diff.d4.binary', 'false');
    git(dir, 'config', 'diff.d4.textconv', upperScript);
    await writeFile(path.join(dir, 'text.d1'), 'hello world\nsecond line\n');
    await writeFile(path.join(dir, 'text.d2'), 'hello world\nsecond line\n');
    await writeFile(
      path.join(dir, 'nul.d3'),
      Buffer.from('hello\x00world\nsecond line\n', 'binary'),
    );
    await writeFile(
      path.join(dir, 'nul.d4'),
      Buffer.from('hello\x00world\nsecond line\n', 'binary'),
    );
    git(dir, 'add', 'text.d1', 'text.d2', 'nul.d3', 'nul.d4');
    const dSeriesBase = doCommit('add D1-D4 old content');
    await writeFile(path.join(dir, 'text.d1'), 'hello world\nthird line\n');
    await writeFile(path.join(dir, 'text.d2'), 'hello world\nthird line\n');
    await writeFile(
      path.join(dir, 'nul.d3'),
      Buffer.from('hello\x00world\nthird line\n', 'binary'),
    );
    await writeFile(
      path.join(dir, 'nul.d4'),
      Buffer.from('hello\x00world\nthird line\n', 'binary'),
    );
    git(dir, 'add', 'text.d1', 'text.d2', 'nul.d3', 'nul.d4');
    const dSeriesHead = doCommit('modify D1-D4');
    dSeriesPair = { from: dSeriesBase, to: dSeriesHead };

    // An empty file under -diff, added then deleted
    await writeFile(path.join(dir, 'empty.forced'), '');
    git(dir, 'add', 'empty.forced');
    const emptyHead = doCommit('add empty.forced');
    emptyForcedAdd = { from: dSeriesHead, to: emptyHead };
    git(dir, 'rm', '-q', 'empty.forced');
    emptyForcedDelete = { from: emptyHead, to: doCommit('delete empty.forced') };

    ctx = createNodeContext({ workDir: dir });
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe.each([
    { change: 'added', getPair: () => emptyForcedAdd },
    { change: 'deleted', getPair: () => emptyForcedDelete },
  ])('Given an empty file under -diff is $change', ({ getPair }) => {
    describe('When renderPatch renders it', () => {
      it('Then the patch is the one git writes, with no binary line', async () => {
        // Arrange
        const { from, to } = getPair();
        const gitPatch = git(dir, 'diff', '--no-ext-diff', from, to);
        const treeDiff = await diff(ctx, { from, to });
        const files = await materialisePatchFiles(ctx, treeDiff.changes, { applyTextconv: true });
        const sut = renderPatch;

        // Act
        const result = sut(files);

        // Assert
        expect(gitPatch).not.toContain('Binary files');
        expect(result).toBe(gitPatch);
      });
    });
  });

  // B1, Bn, Ba, Bd, Bmacro, T2, T2n, N1, N3, N3s, N4 — one numstat family: every
  // fixture drives `diff({ withStat: true })` and compares numstat rows against
  // live git; rows that isolate a specific change additionally pin its StatFields.
  interface ExpectedChange {
    readonly type?: DiffChangeType;
    readonly binary?: boolean;
    readonly added?: number;
    readonly deleted?: number;
  }

  interface NumstatCase {
    readonly label: string;
    readonly getPair: () => CommitPair;
    readonly pathFilter?: string;
    readonly changeCheck?: {
      readonly find: (changes: ReadonlyArray<StatDiffChange>) => StatDiffChange | undefined;
      readonly requireDefined: boolean;
      readonly expected: ExpectedChange;
    };
  }

  const firstChange = (changes: ReadonlyArray<StatDiffChange>): StatDiffChange | undefined =>
    changes[0];

  const findByPath =
    (path: string) =>
    (changes: ReadonlyArray<StatDiffChange>): StatDiffChange | undefined =>
      changes.find((c) => changePath(c) === path);

  const NUMSTAT_CASES: readonly NumstatCase[] = [
    {
      label: '-diff forces binary on a modify (B1)',
      getPair: () => b1ForceBinary,
      changeCheck: {
        find: firstChange,
        requireDefined: false,
        expected: { type: 'modify', added: 0, deleted: 0, binary: true },
      },
    },
    {
      // git reads the CURRENT .gitattributes at diff time; both tsgit and git use
      // the same attributes so the numstat rows must match regardless of override value.
      label: 'removing -diff restores text detection — current attributes drive both (Bn)',
      getPair: () => bnRestoredText,
    },
    {
      label: '-diff forces binary on an add (Ba)',
      getPair: () => baForceBinaryAdd,
      pathFilter: 'new.forced',
      changeCheck: {
        find: findByPath('new.forced'),
        requireDefined: true,
        expected: { type: 'add', added: 0, deleted: 0, binary: true },
      },
    },
    {
      label: '-diff forces binary on a delete (Bd)',
      getPair: () => bdForceBinaryDelete,
      pathFilter: 'new.forced',
      changeCheck: {
        find: findByPath('new.forced'),
        requireDefined: true,
        expected: { type: 'delete', added: 0, deleted: 0, binary: true },
      },
    },
    {
      label: '-diff still forces binary on an over-cap NUL-free line (C8 control)',
      getPair: () => b1LongLineForceBinary,
      pathFilter: 'longline.forced',
      changeCheck: {
        find: findByPath('longline.forced'),
        requireDefined: true,
        expected: { type: 'modify', added: 0, deleted: 0, binary: true },
      },
    },
    {
      label: 'binary macro attribute forces binary (Bmacro)',
      getPair: () => bMacro,
      changeCheck: {
        find: firstChange,
        requireDefined: false,
        expected: { binary: true, added: 0, deleted: 0 },
      },
    },
    {
      // diff=ghost has no [diff "ghost"] config — falls back to current attributes,
      // so both tools honour the same source of truth and rows stay identical.
      label: 'diff=ghost unconfigured driver falls back to current attributes (T2)',
      getPair: () => t2Named,
    },
    {
      label: '-diff replacing diff=ghost forces binary (T2n)',
      getPair: () => t2nNamedForceBinary,
      pathFilter: 'file.ghost',
      changeCheck: {
        find: findByPath('file.ghost'),
        requireDefined: true,
        expected: { type: 'modify', binary: true, added: 0, deleted: 0 },
      },
    },
    {
      label: 'bare diff forces text on a NUL-bearing file (N1)',
      getPair: () => n1ForceText,
      changeCheck: {
        find: firstChange,
        requireDefined: false,
        expected: { binary: false },
      },
    },
    {
      label: 'diff=up textconv with no NUL in raw blob (N3)',
      getPair: () => n3TextconvText,
      pathFilter: 'plain.up',
      changeCheck: {
        find: findByPath('plain.up'),
        requireDefined: true,
        expected: { type: 'modify', binary: false },
      },
    },
    {
      // raw blob has NUL: numstat shows binary even though textconv output is clean.
      label: 'diff=up textconv with NUL in raw blob — numstat binary despite clean textconv (N3s)',
      getPair: () => n3sTextconvNul,
      changeCheck: {
        find: findByPath('nul.up'),
        requireDefined: true,
        expected: { type: 'modify', binary: true, added: 0, deleted: 0 },
      },
    },
    {
      label: 'diff=up textconv clean on both sides (N4)',
      getPair: () => n4TextconvBoth,
      pathFilter: 'other.up',
      changeCheck: {
        find: findByPath('other.up'),
        requireDefined: true,
        expected: { type: 'modify', binary: false },
      },
    },
    {
      label: 'diff.<drv>.binary=true, no textconv, forces binary on text content (D1)',
      getPair: () => dSeriesPair,
      pathFilter: 'text.d1',
      changeCheck: {
        find: findByPath('text.d1'),
        requireDefined: true,
        expected: { type: 'modify', binary: true, added: 0, deleted: 0 },
      },
    },
    {
      label: 'diff.<drv>.binary=true WITH textconv still forces numstat binary (D2)',
      getPair: () => dSeriesPair,
      pathFilter: 'text.d2',
      changeCheck: {
        find: findByPath('text.d2'),
        requireDefined: true,
        expected: { type: 'modify', binary: true, added: 0, deleted: 0 },
      },
    },
    {
      label: 'diff.<drv>.binary=false, no textconv, forces text on a NUL-bearing blob (D3)',
      getPair: () => dSeriesPair,
      pathFilter: 'nul.d3',
      changeCheck: {
        find: findByPath('nul.d3'),
        requireDefined: true,
        expected: { type: 'modify', binary: false },
      },
    },
    {
      label: 'diff.<drv>.binary=false WITH textconv also forces text on a NUL-bearing blob (D4)',
      getPair: () => dSeriesPair,
      pathFilter: 'nul.d4',
      changeCheck: {
        find: findByPath('nul.d4'),
        requireDefined: true,
        expected: { type: 'modify', binary: false },
      },
    },
  ];

  describe('Given a change under a gitattributes diff/binary override (numstat family)', () => {
    describe('When diff is called with withStat: true', () => {
      it.each(NUMSTAT_CASES)('Then numstat matches live git for $label', async (row) => {
        // Arrange
        const { from, to } = row.getPair();
        const gitNumstat = filterByPath(
          git(dir, 'diff', '--numstat', from, to).trim().split('\n'),
          row.pathFilter,
        );

        // Act
        const result = await diff(ctx, { from, to, withStat: true });

        // Assert
        const tsgitNumstat = filterByPath(numstatRowsFrom(result as StatTreeDiff), row.pathFilter);
        expect(tsgitNumstat).toEqual(gitNumstat);
        if (row.changeCheck) {
          const change = row.changeCheck.find((result as StatTreeDiff).changes);
          if (row.changeCheck.requireDefined) expect(change).toBeDefined();
          expect(change).toMatchObject(row.changeCheck.expected);
        }
      });
    });
  });

  // R — rename with -diff: binary override applies on renamed path
  describe('Given a rename change on a file with -diff attribute (R)', () => {
    describe('When diff is called with detectRenames: true and withStat: true', () => {
      it('Then the rename change has binary: true, added: 0, deleted: 0 and live git shows -\\t- for that path', async () => {
        // Arrange — git uses "old => new" path in numstat; tsgit uses newPath only.
        // We verify: (a) tsgit reports binary:true, (b) live git shows `-\t-` for the same path.
        const { from, to } = rRenameForceBinary;
        // git numstat for rename: "-\t-\told.forced => renamed.forced"
        const gitRow = git(dir, 'diff', '--no-ext-diff', '--numstat', '--find-renames', from, to)
          .trim()
          .split('\n')
          .find((l) => l.includes('renamed.forced'));

        // Act
        const result = await diff(ctx, { from, to, detectRenames: true, withStat: true });

        // Assert — tsgit honours -diff on the rename
        const renameChange = (result as StatTreeDiff).changes.find(
          (c) => c.type === 'rename' && c.newPath === 'renamed.forced',
        );
        expect(renameChange).toBeDefined();
        expect(renameChange).toMatchObject({ binary: true, added: 0, deleted: 0 });
        // git also shows `-\t-` (binary marker) for the same rename
        expect(gitRow).toBeDefined();
        expect(gitRow).toMatch(/^-\t-\t/);
      });
    });
  });

  // T3 — diff.<driver>.binary tristate: last config VALUE wins (true then
  // auto), not the first. Both numstat and rename similarity scoring must
  // resolve to the FINAL value (auto → content sniff), never the first
  // ('true' → forced binary).
  describe('Given diff.<drv>.binary set to true then overridden to auto (T3)', () => {
    describe('When diff is called with detectRenames: true and withStat: true', () => {
      it('Then numstat is text (not -\\t-) and the rename similarity score matches git R066', async () => {
        // Arrange
        const { from, to } = t3DriverBinaryTristate;
        const gitNumstat = git(dir, 'diff', '--no-ext-diff', '--numstat', '-M', from, to).trim();
        const gitNameStatus = git(
          dir,
          'diff',
          '--no-ext-diff',
          '--name-status',
          '-M',
          from,
          to,
        ).trim();

        // Act
        const result = await diff(ctx, { from, to, detectRenames: true, withStat: true });

        // Assert — git: real counts (not the `-\t-` binary marker) and R066
        expect(gitNumstat).toBe('1\t1\told.rt => new.rt');
        expect(gitNameStatus).toBe('R066\told.rt\tnew.rt');
        // Assert — tsgit: same rename, text fields, and the identical
        // percentage git's own diffcore-delta computed
        const renameChange = (result as StatTreeDiff).changes.find(
          (c) => c.type === 'rename' && c.newPath === 'new.rt',
        );
        expect(renameChange).toBeDefined();
        expect(renameChange).toMatchObject({ binary: false, added: 1, deleted: 1 });
        if (renameChange?.type === 'rename') {
          expect(toSimilarityPercent(renameChange.similarity.score)).toBe(66);
        }
      });
    });
  });

  // D1-D4 patch rendering: the SAME driver.binary tristate decides the
  // rendered patch, with ONE documented divergence from numstat's own
  // verdict — a configured textconv always renders as text (its output is
  // never NUL), even when binary=true forces numstat's binary marker (D2).
  describe('Given diff.<drv>.binary explicitly true/false, crossed with textconv (D1-D4 patch)', () => {
    describe('When the patch is rendered for each path', () => {
      it.each([
        { path: 'text.d1', label: 'D1 (binary=true, no textconv)', expectBinaryMarker: true },
        { path: 'text.d2', label: 'D2 (binary=true, textconv)', expectBinaryMarker: false },
        {
          path: 'nul.d3',
          label: 'D3 (binary=false, no textconv, NUL content)',
          expectBinaryMarker: false,
        },
        {
          path: 'nul.d4',
          label: 'D4 (binary=false, textconv, NUL content)',
          expectBinaryMarker: false,
        },
      ])(
        'Then the "Binary files ... differ" marker presence for $label matches live git',
        async ({ path: filePath, expectBinaryMarker }) => {
          // Arrange
          const { from, to } = dSeriesPair;
          const gitPatch = git(dir, 'diff', '--no-ext-diff', from, to, '--', filePath);

          // Act
          const treeDiff = await diff(ctx, { from, to });
          const files = await materialisePatchFiles(ctx, treeDiff.changes, { applyTextconv: true });
          const file = files.find((f) => f.change.type === 'modify' && f.change.path === filePath);
          const tsgitPatch = renderPatch(file !== undefined ? [file] : []);

          // Assert — git
          expect(gitPatch.includes('Binary files')).toBe(expectBinaryMarker);
          // Assert — tsgit
          expect(file).toBeDefined();
          expect(tsgitPatch.includes('Binary files')).toBe(expectBinaryMarker);
        },
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('diff.default.binary interop', () => {
  const LINES = Array.from({ length: 40 }, (_, i) => `line ${i} of text`);
  const EDITED = ['none', 'plain', 'nosuch', 'bare', 'py', 'emp'];
  const SETTINGS = ['unset', 'true', 'false'];
  let repo = '';
  let edit: CommitPair;
  let crlfRename: CommitPair;
  let sideMissing: ReadonlyArray<readonly [string, CommitPair]> = [];

  const commitAll = (message: string): string => {
    git(repo, 'add', '-A');
    runGit(['-C', repo, 'commit', '-q', '-m', message], { env: dateEnv(1_700_050_000) });
    return git(repo, 'rev-parse', 'HEAD').trim();
  };

  const writeEdited = async (content: string, nulTail: string): Promise<void> => {
    for (const name of EDITED) await writeFile(path.join(repo, name), content);
    await writeFile(path.join(repo, 'nul'), `x\0${nulTail}\n`);
  };

  /** Stages `id` at each name: no symlink or submodule has to exist in the work tree. */
  const stage = (mode: string, id: string, ...names: ReadonlyArray<string>): void => {
    for (const name of names)
      git(repo, 'update-index', '--add', '--cacheinfo', `${mode},${id},${name}`);
  };

  const commitStaged = (message: string): string => {
    runGit(['-C', repo, 'commit', '-q', '-m', message], { env: dateEnv(1_700_050_000) });
    return git(repo, 'rev-parse', 'HEAD').trim();
  };

  /** Adds, turns, retargets then deletes entries whose attributes alone would call them text. */
  const buildSideMissing = (): ReadonlyArray<readonly [string, CommitPair]> => {
    const start = git(repo, 'rev-parse', 'HEAD').trim();
    const [one, two] = ['HEAD:bare', 'HEAD~2:bare'].map((rev) =>
      git(repo, 'rev-parse', rev).trim(),
    );
    stage('100644', one!, 'new.bare', 'new.py', 'new.none', 'turned.bare');
    stage('120000', one!, 'link.bare');
    stage('160000', start, 'sub.bare');
    const added = commitStaged('add');
    stage('120000', two!, 'turned.bare', 'link.bare');
    stage('160000', added, 'sub.bare');
    const turned = commitStaged('turn and retarget');
    git(repo, 'rm', '-q', '--cached', 'new.bare', 'new.py', 'new.none', 'link.bare', 'sub.bare');
    const deleted = commitStaged('delete');
    return [
      ['added', { from: start, to: added }],
      ['turned or retargeted', { from: added, to: turned }],
      ['deleted', { from: turned, to: deleted }],
    ];
  };

  const configureDefault = (setting: string): void => {
    if (setting !== 'unset') git(repo, 'config', 'diff.default.binary', setting);
  };

  beforeAll(async () => {
    repo = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-diff-default-binary-')));
    runGit(['init', '-q', '-b', 'main', repo]);
    runGit(['-C', repo, 'config', 'user.name', 'Ada']);
    runGit(['-C', repo, 'config', 'user.email', 'ada@example.com']);
    await appendFile(path.join(repo, '.git', 'config'), '[diff "emp"]\n');
    await writeFile(
      path.join(repo, '.gitattributes'),
      'plain diff=default\nnosuch diff=nosuch\nbare diff\npy diff=python\nemp diff=emp\n*.bare diff\n*.py diff=python\n',
    );
    await writeEdited('a b\n', 'y');
    await writeFile(path.join(repo, 'before'), `${LINES.join('\n')}\n`);
    const base = commitAll('base');
    await writeEdited('a  b\n', 'z');
    const edited = commitAll('edit');
    edit = { from: base, to: edited };
    git(repo, 'rm', '-q', 'before');
    await writeFile(path.join(repo, 'after'), `${LINES.join('\r\n')}\r\n`);
    crlfRename = { from: edited, to: commitAll('rename to CRLF') };
    sideMissing = buildSideMissing();
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  describe.each(SETTINGS)('Given diff.default.binary is %s', (setting) => {
    beforeAll(() => configureDefault(setting));

    describe('When diff is called with withStat: true', () => {
      it('Then numstat matches live git', async () => {
        // Arrange
        const { from, to } = edit;
        const expected = git(repo, 'diff', '--no-ext-diff', '--numstat', from, to)
          .trim()
          .split('\n');
        const sut = diff;

        // Act
        const result = await sut(createNodeContext({ workDir: repo }), {
          from,
          to,
          withStat: true,
        });

        // Assert
        expect(numstatRowsFrom(result as StatTreeDiff)).toEqual(expected);
      });
    });

    describe('When diff lists entries with a side missing or not a regular file', () => {
      it('Then numstat and the binary markers of the patch match live git', async () => {
        for (const [label, { from, to }] of sideMissing) {
          // Arrange
          const range = ['--no-ext-diff', '--no-renames', from, to];
          const rows = git(repo, 'diff', '--numstat', ...range)
            .trim()
            .split('\n');
          const markers = git(repo, 'diff', ...range).match(/^Binary files .*$/gm);
          const context = createNodeContext({ workDir: repo });
          const sut = diff;

          // Act
          const result = await sut(context, { from, to, withStat: true });
          const files = await materialisePatchFiles(context, result.changes, {
            applyTextconv: true,
          });

          // Assert
          expect(numstatRowsFrom(result as StatTreeDiff), label).toEqual(rows);
          expect(renderPatch(files).match(/^Binary files .*$/gm), label).toEqual(markers);
        }
      });
    });

    describe('When diff is called with ignoreWhitespace: all', () => {
      it('Then the paths listed match live git', async () => {
        // Arrange
        const { from, to } = edit;
        const expected = git(repo, 'diff', '--no-ext-diff', '-w', '--name-status', from, to)
          .trim()
          .split('\n');
        const sut = diff;

        // Act
        const result = await sut(createNodeContext({ workDir: repo }), {
          from,
          to,
          ignoreWhitespace: 'all',
        });

        // Assert
        expect(result.changes.map((c) => `M\t${primaryPath(c)}`)).toEqual(expected);
      });
    });

    describe('When diff detects a rename that only turns LF into CRLF', () => {
      it('Then the pairing matches live git', async () => {
        // Arrange
        const { from, to } = crlfRename;
        const expected = git(repo, 'diff', '--no-ext-diff', '-M', '--name-status', from, to)
          .trim()
          .split('\n')
          .map((line) => line.charAt(0));
        const sut = diff;

        // Act
        const result = await sut(createNodeContext({ workDir: repo }), {
          from,
          to,
          detectRenames: true,
        });

        // Assert
        expect(expected).toEqual(setting === 'true' ? ['A', 'D'] : ['R']);
        expect(result.changes.map((c) => c.type.charAt(0).toUpperCase())).toEqual(expected);
      });
    });
  });
});
