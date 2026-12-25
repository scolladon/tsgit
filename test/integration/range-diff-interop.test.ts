/**
 * Cross-tool interop — `range-diff`. Builds repositories with canonical git
 * (deterministic dates, signing off), runs real `git range-diff -s`, and
 * reconstructs that output byte-for-byte from tsgit's structured
 * `RangeDiffEntry[]` (positions, oids, status marker, subject). The assignment —
 * exact + min-cost matching, the integer-division creation threshold, and the
 * interleaved output order — is what is pinned; the library emits no line. The
 * structured `diffOfDiffs` is additionally checked present + non-trivial for a
 * changed pair (its rendered body is a caller projection, per R-279).
 *
 * @proves
 *   surface:        rangeDiff
 *   bucket:         cross-tool-interop
 *   unique:         tsgit's range-diff data reconstructs canonical `git range-diff -s`
 *   interopSurface: rangeDiff
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  type RangeDiffEntry,
  rangeDiff as rangeDiffCmd,
} from '../../src/application/commands/range-diff.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import type { Context } from '../../src/ports/context.js';
import { writeRawObject } from './commit-text-fixtures.js';
import {
  GIT_AVAILABLE,
  git,
  runGit,
  runGitBytes,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';

const SETUP_TIMEOUT = 60_000;

const datedEnv = (epoch: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A U Thor',
  GIT_AUTHOR_EMAIL: 'author@x',
  GIT_AUTHOR_DATE: `${epoch} +0000`,
  GIT_COMMITTER_NAME: 'A U Thor',
  GIT_COMMITTER_EMAIL: 'author@x',
  GIT_COMMITTER_DATE: `${epoch} +0000`,
});

let clock = 1_700_000_000;

const writeAndCommit = async (
  dir: string,
  file: string,
  content: string,
  message: string,
): Promise<void> => {
  clock += 60;
  await writeFile(path.join(dir, file), content);
  runGit(['-C', dir, 'add', '-A'], { env: datedEnv(clock) });
  runGit(['-C', dir, 'commit', '-q', '-m', message], { env: datedEnv(clock) });
};

const MARKER: Record<RangeDiffEntry['status'], string> = {
  unchanged: '=',
  changed: '!',
  'only-old': '<',
  'only-new': '>',
};

/** Reconstruct `git range-diff -s` from the structured entries. */
const reconstructS = (entries: ReadonlyArray<RangeDiffEntry>): string => {
  const oldCount = Math.max(0, ...entries.flatMap((e) => (e.old ? [e.old.position] : [])));
  const newCount = Math.max(0, ...entries.flatMap((e) => (e.new ? [e.new.position] : [])));
  const width = String(1 + Math.max(oldCount, newCount)).length;
  const dashes = '-'.repeat(7);
  const cell = (commit?: { position: number; id: string }): string =>
    commit
      ? `${String(commit.position).padStart(width)}:  ${commit.id.slice(0, 7)}`
      : `${'-'.padStart(width)}:  ${dashes}`;
  return `${entries
    .map((e) => `${cell(e.old)} ${MARKER[e.status]} ${cell(e.new)} ${e.subject}`)
    .join('\n')}\n`;
};

let root: string;
let ctx: Context;
let baseRev: string;

const range = (base: string, tip: string) => ({ base, tip });

const runs = GIT_AVAILABLE ? describe : describe.skip;

runs('range-diff interop', () => {
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'tsgit-rangediff-'));
    runGit(['-C', root, 'init', '-q', '-b', 'main'], { env: datedEnv(clock) });
    ctx = createNodeContext({ workDir: root });

    // base commit, then two diverging series (v1 "old", v2 "new").
    const big = (changed: string): string => {
      const lines: string[] = [];
      for (let n = 1; n <= 25; n++) lines.push(n === 13 ? changed : `line ${n}`);
      return `${lines.join('\n')}\n`;
    };
    await writeAndCommit(root, 'seed.txt', 'seed\n', 'seed');
    const base = git(root, 'rev-parse', 'HEAD').trim();

    // A function-bearing source file whose change sits inside `compute()`, so
    // git emits an `@@ src.c: int compute(int n)` heading — exercising the
    // funcname path in the cost / `=`/`!` decision the `-s` assertion pins.
    const src = (last: string): string =>
      `int compute(int n)\n{\n\tint total = 0;\n\tfor (int i = 0; i < n; i++)\n\t\ttotal += i;\n\t${last}\n}\n`;

    runGit(['-C', root, 'checkout', '-q', '-b', 'v1'], { env: datedEnv(clock) });
    await writeAndCommit(root, 'a.txt', big('thirteen'), 'feat A');
    await writeAndCommit(root, 'b.txt', 'just b\n', 'feat B');
    await writeAndCommit(root, 'c.txt', big('c-only-old'), 'feat C');
    await writeAndCommit(root, 'src.c', src('return total;'), 'feat S');

    runGit(['-C', root, 'checkout', '-q', base], { env: datedEnv(clock) });
    runGit(['-C', root, 'checkout', '-q', '-b', 'v2'], { env: datedEnv(clock) });
    await writeAndCommit(root, 'a.txt', big('thirteen'), 'feat A'); // identical → '='
    await writeAndCommit(root, 'c.txt', big('c-changed-new'), 'feat C'); // big, near-identical → '!'
    await writeAndCommit(root, 'e.txt', 'just e\n', 'feat E'); // new → '>'
    await writeAndCommit(root, 'src.c', src('return total + 1;'), 'feat S'); // funcname-bearing change

    baseRev = base;
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe('Given the base commit and diverging v1/v2 series built in beforeAll', () => {
    describe('When range-diff -s runs with default options', () => {
      it('Then range-diff -s reconstructs byte-for-byte', async () => {
        // Arrange
        const expected = git(root, 'range-diff', '-s', `${baseRev}..v1`, `${baseRev}..v2`);

        // Act
        const entries = await rangeDiffCmd(ctx, {
          old: range(baseRev, 'v1'),
          new: range(baseRev, 'v2'),
        });

        // Assert
        expect(reconstructS(entries)).toBe(expected);
      });
    });

    describe('When range-diff -s runs with --creation-factor=1', () => {
      it('Then --creation-factor=1 reconstructs byte-for-byte', async () => {
        // Arrange — a low factor forces creations/deletions over fuzzy matches
        const expected = git(
          root,
          'range-diff',
          '-s',
          '--creation-factor=1',
          `${baseRev}..v1`,
          `${baseRev}..v2`,
        );

        // Act
        const entries = await rangeDiffCmd(ctx, {
          old: range(baseRev, 'v1'),
          new: range(baseRev, 'v2'),
          creationFactor: 1,
        });

        // Assert
        expect(reconstructS(entries)).toBe(expected);
      });
    });

    describe('When range-diff -s runs with --left-only', () => {
      it('Then --left-only is the entries that touch the old range', async () => {
        // Arrange
        const expected = git(
          root,
          'range-diff',
          '-s',
          '--left-only',
          `${baseRev}..v1`,
          `${baseRev}..v2`,
        );

        // Act
        const entries = await rangeDiffCmd(ctx, {
          old: range(baseRev, 'v1'),
          new: range(baseRev, 'v2'),
        });
        const leftOnly = entries.filter((e) => e.old);

        // Assert
        expect(reconstructS(leftOnly)).toBe(expected);
      });
    });

    describe('When a changed pair is inspected for its diff-of-diffs', () => {
      it('Then a changed pair carries a diff-of-diffs over the ## patch texts', async () => {
        // Arrange & Act
        const entries = await rangeDiffCmd(ctx, {
          old: range(baseRev, 'v1'),
          new: range(baseRev, 'v2'),
        });
        const changed = entries.find((e) => e.status === 'changed');

        // Assert — the structured diff-of-diffs is present and non-trivial
        expect(changed?.diffOfDiffs).toBeDefined();
        expect(changed?.diffOfDiffs?.hunks.some((h) => h.kind !== 'common')).toBe(true);
      });
    });
  });

  // C8 — a NUL-free single line over MAX_LINE_BYTES: the line-length cap no longer
  // decides isBinary, so each commit's per-file diff carries full text hunks instead
  // of collapsing to an identical "Binary files … differ" line. Before the fix both
  // sides render that identical binary line regardless of content, so the pair looks
  // unchanged; after the fix the real content difference surfaces as `changed`, with a
  // non-trivial diff-of-diffs — matching git. Isolated repo/series: a huge single-line
  // file would otherwise disturb the funcname/cost matching pinned by the tests above.
  describe('Given a series introducing a NUL-free over-cap single line differently on each side', () => {
    let longRoot: string;
    let longCtx: Context;
    let longBase: string;

    beforeAll(async () => {
      longRoot = await mkdtemp(path.join(os.tmpdir(), 'tsgit-rangediff-longline-'));
      runGit(['-C', longRoot, 'init', '-q', '-b', 'main'], { env: datedEnv(clock) });
      longCtx = createNodeContext({ workDir: longRoot });

      await writeAndCommit(longRoot, 'seed.txt', 'seed\n', 'seed');
      longBase = git(longRoot, 'rev-parse', 'HEAD').trim();

      runGit(['-C', longRoot, 'checkout', '-q', '-b', 'lv1'], { env: datedEnv(clock) });
      await writeAndCommit(longRoot, 'longline.txt', `${'a'.repeat(69_999)}X\n`, 'feat long');

      runGit(['-C', longRoot, 'checkout', '-q', longBase], { env: datedEnv(clock) });
      runGit(['-C', longRoot, 'checkout', '-q', '-b', 'lv2'], { env: datedEnv(clock) });
      await writeAndCommit(longRoot, 'longline.txt', `${'a'.repeat(69_999)}Y\n`, 'feat long');
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      if (longRoot) await rm(longRoot, { recursive: true, force: true });
    });

    describe('When range-diff -s runs with --creation-factor=999 (so the pair actually matches)', () => {
      it('Then the pair is reported changed, reconstructs byte-for-byte, and carries real hunks', async () => {
        // Arrange
        const expected = git(
          longRoot,
          'range-diff',
          '-s',
          '--creation-factor=999',
          `${longBase}..lv1`,
          `${longBase}..lv2`,
        );

        // Act
        const entries = await rangeDiffCmd(longCtx, {
          old: range(longBase, 'lv1'),
          new: range(longBase, 'lv2'),
          creationFactor: 999,
        });

        // Assert — status matches git's own verdict, and the matched pair's
        // diff-of-diffs is non-trivial: a collapsed "Binary files" line would be
        // byte-identical on both sides and never surface as a real difference.
        expect(reconstructS(entries)).toBe(expected);
        const changed = entries.find((e) => e.status === 'changed');
        expect(changed?.diffOfDiffs).toBeDefined();
        expect(changed?.diffOfDiffs?.hunks.some((h) => h.kind !== 'common')).toBe(true);
      });
    });
  });

  // C8/DC-16 — a NUL-free file with over 100 000 lines, differing by a single
  // line on each side: the edit distance from either parent to the shared base
  // is 2 (one delete, one insert), far under the cap, so each commit's per-file
  // diff carries full text hunks instead of collapsing into a whole-file
  // replace. Isolated repo/series, matching the longline series above.
  describe('Given a series introducing a many-line file with a single differing line on each side', () => {
    let manyRoot: string;
    let manyCtx: Context;
    let manyBase: string;

    beforeAll(async () => {
      manyRoot = await mkdtemp(path.join(os.tmpdir(), 'tsgit-rangediff-manylines-'));
      runGit(['-C', manyRoot, 'init', '-q', '-b', 'main'], { env: datedEnv(clock) });
      manyCtx = createNodeContext({ workDir: manyRoot });

      const count = 100_001;
      const baseLines = Array.from({ length: count }, (_, i) => `line-${i}`);
      const base = `${baseLines.join('\n')}\n`;
      await writeAndCommit(manyRoot, 'manylines.txt', base, 'seed');
      manyBase = git(manyRoot, 'rev-parse', 'HEAD').trim();

      runGit(['-C', manyRoot, 'checkout', '-q', '-b', 'mv1'], { env: datedEnv(clock) });
      const v1Lines = [...baseLines];
      v1Lines[5] = 'V1 CHANGE';
      await writeAndCommit(manyRoot, 'manylines.txt', `${v1Lines.join('\n')}\n`, 'feat many');

      runGit(['-C', manyRoot, 'checkout', '-q', manyBase], { env: datedEnv(clock) });
      runGit(['-C', manyRoot, 'checkout', '-q', '-b', 'mv2'], { env: datedEnv(clock) });
      const v2Lines = [...baseLines];
      v2Lines[5] = 'V2 CHANGE';
      await writeAndCommit(manyRoot, 'manylines.txt', `${v2Lines.join('\n')}\n`, 'feat many');
    }, SETUP_TIMEOUT);

    afterAll(async () => {
      if (manyRoot) await rm(manyRoot, { recursive: true, force: true });
    });

    describe('When range-diff -s runs', () => {
      it('Then the pair is reported changed, reconstructs byte-for-byte, and carries real hunks', async () => {
        // Arrange
        const expected = git(manyRoot, 'range-diff', '-s', `${manyBase}..mv1`, `${manyBase}..mv2`);

        // Act
        const entries = await rangeDiffCmd(manyCtx, {
          old: range(manyBase, 'mv1'),
          new: range(manyBase, 'mv2'),
        });

        // Assert — status matches git's own verdict, and the matched pair's
        // diff-of-diffs is non-trivial: a collapsed whole-file replace would
        // never surface the specific line-level difference.
        expect(reconstructS(entries)).toBe(expected);
        const changed = entries.find((e) => e.status === 'changed');
        expect(changed?.diffOfDiffs).toBeDefined();
        expect(changed?.diffOfDiffs?.hunks.some((h) => h.kind !== 'common')).toBe(true);
      });
    });
  });
});

const ABSENT = `cd${'0'.repeat(38)}`;

/** What `git range-diff` prints on stderr, rebuilt from tsgit's logged lines and refusal. */
const rebuiltRangeStderr = (logged: ReadonlyArray<string>, expression: string): string =>
  `${logged.map((line) => `error: ${line}\n`).join('')}fatal: Invalid revision range ${expression}\n`;

describe.skipIf(!GIT_AVAILABLE)('range-diff interop — range setup', () => {
  let dir: string;
  const ids = new Map<string, string>();

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-range-diff-setup-'));
    runGit(['init', '-q', '-b', 'main', dir]);
    await writeAndCommit(dir, 'a', 'a\n', 'root');
    const root = git(dir, 'rev-parse', 'HEAD').trim();
    const blob = git(dir, 'rev-parse', 'HEAD:a').trim();
    const body = `tree ${blob}\nparent ${root}\nauthor A U Thor <author@x> ${clock} +0000\ncommitter A U Thor <author@x> ${clock} +0000\n\ntb\n`;
    const blobTree = runGit(
      ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin', '--literally'],
      {
        input: body,
      },
    ).trim();
    await writeAndCommit(dir, 'b', 'b\n', 'two');
    const two = git(dir, 'rev-parse', 'HEAD').trim();
    ids.set('ROOT', root).set('C2', two).set('B', blob).set('TB', blobTree).set('M', ABSENT);
    ids.set('T', git(dir, 'rev-parse', 'HEAD~1^{tree}').trim());
  }, SETUP_TIMEOUT);

  afterAll(async () => rm(dir, { recursive: true, force: true }));

  describe.each([
    { old: ['B', 'TB'], new: ['ROOT', 'TB'] },
    { old: ['ROOT', 'TB'], new: ['B', 'TB'] },
    { old: ['M', 'C2'], new: ['ROOT', 'C2'] },
    { old: ['ROOT', 'C2'], new: ['ROOT', 'M'] },
  ])('Given range-diff $old $new', ({ old, new: next }) => {
    describe('When both tools set the ranges up', () => {
      it('Then tsgit refuses the range git dies on, after the error lines git prints', async () => {
        // Arrange
        const [oldBase, oldTip, newBase, newTip] = [...old, ...next].map(
          (name) => ids.get(name) ?? name,
        );
        const peer = tryRunGitWithExit([
          '-C',
          dir,
          'range-diff',
          `${oldBase}..${oldTip}`,
          `${newBase}..${newTip}`,
        ]);
        const logged: string[] = [];
        const base = createNodeContext({ workDir: dir });
        const ctx: Context = { ...base, logger: { error: (line: string) => logged.push(line) } };
        const sut = rangeDiffCmd;

        // Act
        const caught = await sut(ctx, {
          old: { base: oldBase ?? '', tip: oldTip ?? '' },
          new: { base: newBase ?? '', tip: newTip ?? '' },
        }).then(
          () => undefined,
          (error: unknown) => error,
        );

        // Assert
        const data = (
          caught as { readonly data?: { readonly code: string; readonly expression: string } }
        ).data;
        expect(data?.code).toBe('INVALID_REVISION_RANGE');
        expect(peer.exitCode).toBe(128);
        expect(rebuiltRangeStderr(logged, data?.expression ?? '')).toBe(peer.stderr);
      });
    });
  });

  const spelt = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
    names.map((name) => name.replace(/[A-Z][A-Z0-9]*/g, (id) => ids.get(id) ?? id));

  interface Run {
    readonly peer: { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
    readonly result: unknown;
    readonly logged: ReadonlyArray<string>;
  }

  const runBoth = async (old: ReadonlyArray<string>, next: ReadonlyArray<string>): Promise<Run> => {
    const [oldBase = '', oldTip = '', newBase = '', newTip = ''] = spelt([...old, ...next]);
    const peer = tryRunGitWithExit([
      '-C',
      dir,
      'range-diff',
      '-s',
      `${oldBase}..${oldTip}`,
      `${newBase}..${newTip}`,
    ]);
    const logged: string[] = [];
    const base = createNodeContext({ workDir: dir });
    const ctx: Context = { ...base, logger: { error: (line: string) => logged.push(line) } };
    const result = await rangeDiffCmd(ctx, {
      old: { base: oldBase, tip: oldTip },
      new: { base: newBase, tip: newTip },
    }).then(
      (entries) => entries,
      (error: unknown) => (error as { readonly data: unknown }).data,
    );
    return { peer, result, logged };
  };

  describe.each([
    { old: ['C2', 'C2'], new: ['C2', 'C2'] },
    { old: ['ROOT', 'ROOT'], new: ['ROOT', 'C2'] },
    { old: ['ROOT', 'C2'], new: ['C2', 'C2'] },
    { old: ['T', 'T'], new: ['ROOT', 'C2'] },
    { old: ['', 'C2'], new: ['ROOT', 'C2'] },
  ])('Given range-diff $old $new', ({ old, new: next }) => {
    describe('When both tools check the ranges', () => {
      it('Then both refuse for want of two commit ranges', async () => {
        // Arrange
        const sut = runBoth;

        // Act
        const { peer, result } = await sut(old, next);

        // Assert
        const { code } = result as { readonly code: string };
        expect({ code, exitCode: peer.exitCode }).toEqual({
          code: 'NEED_TWO_COMMIT_RANGES',
          exitCode: 129,
        });
        expect(peer.stderr.startsWith('fatal: need two commit ranges\n')).toBe(true);
      });
    });
  });

  describe.each([
    { old: ['T', 'C2'], new: ['ROOT', 'C2'] },
    { old: ['ROOT', 'T'], new: ['ROOT', 'C2'] },
    { old: ['ROOT', 'C2'], new: ['ROOT', 'B'] },
    { old: ['ROOT', ''], new: ['ROOT', 'C2'] },
  ])('Given range-diff $old $new', ({ old, new: next }) => {
    describe('When both tools compare the ranges', () => {
      it('Then tsgit lists what git prints', async () => {
        // Arrange
        const sut = runBoth;

        // Act
        const { peer, result } = await sut(old, next);

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(reconstructS(result as ReadonlyArray<RangeDiffEntry>)).toBe(peer.stdout);
      });
    });
  });

  describe.each([
    { old: ['TB^{tree}', 'C2'], new: ['ROOT', 'C2'] },
    { old: ['ROOT', 'C2'], new: ['B', 'TB^{tree}'] },
  ])('Given range-diff $old $new', ({ old, new: next }) => {
    describe('When both tools read the range ends', () => {
      it('Then tsgit logs the typing conflict and refuses the bad revision git dies on', async () => {
        // Arrange
        const sut = runBoth;

        // Act
        const { peer, result, logged } = await sut(old, next);

        // Assert
        const { code, expression } = result as {
          readonly code: string;
          readonly expression: string;
        };
        expect(code).toBe('REVPARSE_UNRESOLVED');
        expect({ exitCode: peer.exitCode, stderr: peer.stderr }).toEqual({
          exitCode: 128,
          stderr: `${logged.map((line) => `error: ${line}\n`).join('')}fatal: bad revision '${expression}'\n`,
        });
      });
    });
  });
});

/** One side's commit over the seed; every string holds one character per byte. */
interface Side {
  readonly headers: string;
  readonly name: string;
  readonly subjectLine: string;
  readonly fileLine: string;
}

interface TextRow {
  readonly label: string;
  readonly old: Side;
  readonly new: Side;
  readonly status: RangeDiffEntry['status'];
}

const LATIN1_HEADER = 'encoding ISO-8859-1\n';

const side = (overrides: Partial<Side>): Side => ({
  headers: '',
  name: 'J\xE9',
  subjectLine: 'caf\xE9',
  fileLine: 'x',
  ...overrides,
});

const asciiSide = (fileLine: string): Side => side({ subjectLine: 'cafe', fileLine });

const TEXT_ROWS: ReadonlyArray<TextRow> = [
  {
    label: 'a commit under an encoding header and its UTF-8 twin',
    old: side({ headers: LATIN1_HEADER }),
    new: side({ name: 'J\xC3\xA9', subjectLine: 'caf\xC3\xA9' }),
    status: 'unchanged',
  },
  {
    label: 'two commits under an encoding header that differ by one byte',
    old: side({ headers: LATIN1_HEADER }),
    new: side({ headers: LATIN1_HEADER, subjectLine: 'caf\xE8' }),
    status: 'changed',
  },
  {
    label: 'a raw commit and the same text in UTF-8',
    old: side({}),
    new: side({ name: 'J\xC3\xA9', subjectLine: 'caf\xC3\xA9' }),
    status: 'changed',
  },
  {
    label: 'two raw commits that differ by one byte',
    old: side({}),
    new: side({ subjectLine: 'caf\xE8' }),
    status: 'changed',
  },
  {
    label: 'two ASCII commits whose file lines differ by one byte',
    old: asciiSide('x \xE9'),
    new: asciiSide('x \xE8'),
    status: 'changed',
  },
  { label: 'a raw commit and itself', old: side({}), new: side({}), status: 'unchanged' },
  {
    label: 'two UTF-8 commits that differ by one letter',
    old: side({ name: 'J\xC3\xA9', subjectLine: 'caf\xC3\xA9' }),
    new: side({ name: 'J\xC3\xA9', subjectLine: 'caf\xC3\xA8' }),
    status: 'changed',
  },
];

/** The changed lines of the diff of diffs, marker first, one character per byte. */
const rebuiltChangedLines = (entries: ReadonlyArray<RangeDiffEntry>): ReadonlyArray<string> =>
  entries.flatMap(({ diffOfDiffs }) => {
    if (diffOfDiffs === undefined) return [];
    const marked = (marker: string, lines: ReadonlyArray<Uint8Array>): ReadonlyArray<string> =>
      lines.map((line) => `${marker}${Buffer.from(line).toString('latin1')}`);
    return diffOfDiffs.hunks.flatMap((hunk) => {
      if (hunk.kind === 'common') return [];
      return hunk.kind === 'ours-only'
        ? marked('-', diffOfDiffs.oursLines.slice(hunk.oursStart, hunk.oursEnd))
        : marked('+', diffOfDiffs.theirsLines.slice(hunk.theirsStart, hunk.theirsEnd));
    });
  });

/** The changed lines git prints under its summary, past its four-space margin. */
const printedChangedLines = (printed: Uint8Array): ReadonlyArray<string> =>
  Buffer.from(printed)
    .toString('latin1')
    .split('\n')
    .filter((line) => /^ {4}[-+]/.test(line))
    .map((line) => `${line.slice(4)}\n`);

describe.skipIf(!GIT_AVAILABLE)('range-diff interop — commit text', () => {
  let dir: string;
  let seed: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-range-diff-text-'));
    runGit(['init', '-q', '-b', 'main', dir]);
    await writeAndCommit(dir, 'f', 'seed\n', 'seed');
    seed = git(dir, 'rev-parse', 'HEAD').trim();
  }, SETUP_TIMEOUT);

  afterAll(async () => rm(dir, { recursive: true, force: true }));

  const commitSide = async (spec: Side): Promise<string> => {
    await writeFile(path.join(dir, 'f'), Buffer.from(`${spec.fileLine}\n`, 'latin1'));
    git(dir, 'add', 'f');
    const tree = git(dir, 'write-tree').trim();
    const person = `${spec.name} <a@x> 1700000000 +0000`;
    const header = `tree ${tree}\nparent ${seed}\nauthor ${person}\ncommitter ${person}\n`;
    return writeRawObject(dir, 'commit', `${header}${spec.headers}\n${spec.subjectLine}\n`);
  };

  describe.each(TEXT_ROWS)('Given $label', (row) => {
    describe('When both tools compare them', () => {
      it('Then the summary and the changed lines are the bytes git prints', async () => {
        // Arrange
        const oldTip = await commitSide(row.old);
        const newTip = await commitSide(row.new);
        const ranges = [`${seed}..${oldTip}`, `${seed}..${newTip}`];
        const compare = ['-C', dir, 'range-diff', '--creation-factor=999'];
        const summary = runGitBytes([...compare, '-s', ...ranges]);
        const printed = runGitBytes([...compare, ...ranges]);
        const ctx = createNodeContext({ workDir: dir });
        const sut = rangeDiffCmd;

        // Act
        const result = await sut(ctx, {
          old: range(seed, oldTip),
          new: range(seed, newTip),
          creationFactor: 999,
        });

        // Assert
        expect(result.map((entry) => entry.status)).toEqual([row.status]);
        expect(Buffer.compare(encodeEscaped(reconstructS(result)), summary)).toBe(0);
        expect(rebuiltChangedLines(result)).toEqual(printedChangedLines(printed));
      });
    });
  });
});
