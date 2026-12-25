/**
 * Cross-tool interop — `blame`. Builds repositories with canonical git
 * (deterministic dates, signing off), runs tsgit's `blame`, reconstructs
 * `git blame --porcelain` from the structured `BlameResult`, and asserts the
 * reconstruction is byte-identical to real `git blame --porcelain`.
 *
 * Faithfulness is pinned on the DATA (per-line commit, original/final line
 * numbers, rename-aware source path, author/committer/summary, boundary,
 * previous) — the library emits no porcelain line of its own. Repos are built
 * once in `beforeAll` (mirroring `describe-interop`) to keep git spawns low.
 *
 * @proves
 *   surface:        blame
 *   bucket:         cross-tool-interop
 *   unique:         tsgit's blame data reconstructs canonical `git blame --porcelain`
 *   interopSurface: blame
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { type BlameLine, type BlameResult, blame } from '../../src/application/commands/blame.js';
import { encodeEscaped } from '../../src/domain/objects/encoding.js';
import { ZERO_OID } from '../../src/domain/objects/object-id.js';
import type { Context } from '../../src/ports/context.js';
import { cleanHistory, expectSameBytes, utf8CleanHistory } from './commit-text-fixtures.js';
import {
  GIT_AVAILABLE,
  git,
  runGit,
  runGitBytes,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { buildTwins, disposeStops } from './rebase-patch-fixtures.js';

/** Porcelain renders the zero oid for the "Not Committed Yet" pseudo-commit. */
const oidOf = (line: BlameLine): string => (line.committed ? line.commit : ZERO_OID);

const SETUP_TIMEOUT = 60_000;
const decoder = new TextDecoder();

const datedEnv = (epoch: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A U Thor',
  GIT_AUTHOR_EMAIL: 'author@example.com',
  GIT_AUTHOR_DATE: `${epoch} +0000`,
  GIT_COMMITTER_NAME: 'A U Thor',
  GIT_COMMITTER_EMAIL: 'author@example.com',
  GIT_COMMITTER_DATE: `${epoch} +0000`,
});

let clock = 1_700_000_000;

const makeRepo = async (slug: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `tsgit-blame-${slug}-`));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'A U Thor');
  git(dir, 'config', 'user.email', 'author@example.com');
  return dir;
};

const commitContent = async (dir: string, file: string, content: string): Promise<void> => {
  clock += 60;
  await writeFile(path.join(dir, file), content);
  git(dir, 'add', '-A');
  runGit(['-C', dir, 'commit', '-q', '-m', `edit ${file}`], { env: datedEnv(clock) });
};

/**
 * git's "Not Committed Yet" identity is fabricated at the current wall-clock time;
 * the library emits none of it, so the renderer supplies it. `author-time`/`-tz`
 * carry placeholders that `scrubNow` (below) normalises on both sides — every other
 * byte (oid, identity, summary, previous) stays pinned.
 */
const uncommittedBlock = (line: BlameLine): string => {
  const lines = [
    'author Not Committed Yet',
    'author-mail <not.committed.yet>',
    'author-time 0',
    'author-tz +0000',
    'committer Not Committed Yet',
    'committer-mail <not.committed.yet>',
    'committer-time 0',
    'committer-tz +0000',
    `summary Version of ${line.sourcePath} from ${line.sourcePath}`,
    ...(line.previous !== undefined
      ? [`previous ${line.previous.commit} ${line.previous.path}`]
      : []),
    `filename ${line.sourcePath}`,
  ];
  return `${lines.join('\n')}\n`;
};

const metadataBlock = (line: BlameLine): string => {
  if (!line.committed) return uncommittedBlock(line);
  const lines = [
    `author ${line.author.name}`,
    `author-mail <${line.author.email}>`,
    `author-time ${line.author.timestamp}`,
    `author-tz ${line.author.timezoneOffset}`,
    `committer ${line.committer.name}`,
    `committer-mail <${line.committer.email}>`,
    `committer-time ${line.committer.timestamp}`,
    `committer-tz ${line.committer.timezoneOffset}`,
    `summary ${line.summary}`,
    ...(line.boundary ? ['boundary'] : []),
    ...(line.previous !== undefined
      ? [`previous ${line.previous.commit} ${line.previous.path}`]
      : []),
    `filename ${line.sourcePath}`,
  ];
  return `${lines.join('\n')}\n`;
};

const isContiguous = (a: BlameLine, b: BlameLine): boolean =>
  oidOf(b) === oidOf(a) && b.finalLine === a.finalLine + 1 && b.sourceLine === a.sourceLine + 1;

/** Reconstruct `git blame --porcelain` output from tsgit's structured result. */
const renderPorcelain = (result: BlameResult): string => {
  const seen = new Set<string>();
  const out: string[] = [];
  let i = 0;
  while (i < result.lines.length) {
    const start = i;
    while (i + 1 < result.lines.length && isContiguous(result.lines[i]!, result.lines[i + 1]!)) i++;
    const count = i - start + 1;
    for (let k = start; k <= i; k++) {
      const line = result.lines[k]!;
      const oid = oidOf(line);
      const header = `${oid} ${line.sourceLine} ${line.finalLine}`;
      out.push(k === start ? `${header} ${count}\n` : `${header}\n`);
      if (!seen.has(oid)) {
        seen.add(oid);
        out.push(metadataBlock(line));
      }
      out.push(`\t${decoder.decode(line.content)}`);
    }
    i++;
  }
  return out.join('');
};

const gitPorcelain = (dir: string, file: string, ...flags: string[]): string =>
  git(dir, 'blame', '--porcelain', ...flags, 'HEAD', '--', file);

/** Bare `git blame --porcelain <file>` — the working-tree pseudo-commit form (no rev). */
const gitPorcelainWorktree = (dir: string, file: string, ...flags: string[]): string =>
  git(dir, 'blame', '--porcelain', ...flags, file);

/**
 * git fabricates the pseudo-commit's author/committer time and tz at the current
 * wall-clock instant (the one byte sequence it cannot reproduce). Normalise both
 * sides' "Not Committed Yet" time/tz so every other byte stays pinned. Anchored on
 * `committer Not Committed Yet`, so committed lines' real times are untouched.
 */
const scrubNow = (porcelain: string): string =>
  porcelain.replace(
    /author-time \d+\nauthor-tz [+-]\d{4}\ncommitter Not Committed Yet\ncommitter-mail <not\.committed\.yet>\ncommitter-time \d+\ncommitter-tz [+-]\d{4}/g,
    'author-time 0\nauthor-tz +0000\ncommitter Not Committed Yet\ncommitter-mail <not.committed.yet>\ncommitter-time 0\ncommitter-tz +0000',
  );

describe.skipIf(!GIT_AVAILABLE)('blame interop', () => {
  let linear: { dir: string; ctx: Context };
  let prepend: { dir: string; ctx: Context };
  let merged: { dir: string; ctx: Context };
  let renamed: { dir: string; ctx: Context };
  let worktree: { dir: string; ctx: Context };
  let deepAncestry: { dir: string; ctx: Context };
  let oursMerge: { dir: string; ctx: Context };
  let rangeMatrix: { dir: string; ctx: Context };
  let rangeMatrixBase: string;
  let emptyFile: { dir: string; ctx: Context };
  let fanOut: { dir: string; ctx: Context };
  let inexactCompetition: { dir: string; ctx: Context };
  let basenameCompetition: { dir: string; ctx: Context };

  beforeAll(async () => {
    const linearDir = await makeRepo('linear');
    await commitContent(linearDir, 'f.txt', 'line1\nline2\nline3\n');
    await commitContent(linearDir, 'f.txt', 'line1\nline2-mod\nline3\nline4\n');
    linear = { dir: linearDir, ctx: createNodeContext({ workDir: linearDir }) };

    const prependDir = await makeRepo('prepend');
    await commitContent(prependDir, 'f.txt', 'orig1\norig2\n');
    await commitContent(prependDir, 'f.txt', 'new1\nnew2\norig1\norig2\n');
    prepend = { dir: prependDir, ctx: createNodeContext({ workDir: prependDir }) };

    const mergeDir = await makeRepo('merge');
    await commitContent(mergeDir, 'f.txt', 'a\nb\nc\n');
    git(mergeDir, 'checkout', '-q', '-b', 'side');
    await commitContent(mergeDir, 'f.txt', 'a-side\nb\nc\n');
    git(mergeDir, 'checkout', '-q', 'main');
    await commitContent(mergeDir, 'f.txt', 'a\nb\nc-main\n');
    clock += 60;
    runGit(['-C', mergeDir, 'merge', '-q', '--no-edit', 'side'], { env: datedEnv(clock) });
    merged = { dir: mergeDir, ctx: createNodeContext({ workDir: mergeDir }) };

    const renameDir = await makeRepo('rename');
    await commitContent(renameDir, 'f.txt', 'l1\nl2\n');
    await commitContent(renameDir, 'f.txt', 'l1\nl2-mod\n');
    git(renameDir, 'mv', 'f.txt', 'renamed.txt');
    clock += 60;
    runGit(['-C', renameDir, 'commit', '-q', '-m', 'rename'], { env: datedEnv(clock) });
    renamed = { dir: renameDir, ctx: createNodeContext({ workDir: renameDir }) };

    // Worktree: commit a/b/c, then dirty line 2 + append a line (uncommitted), and
    // stage a never-committed new file — covers the modified, appended, and
    // staged-new pseudo-commit cases.
    const worktreeDir = await makeRepo('worktree');
    await commitContent(worktreeDir, 'f.txt', 'a\nb\nc\n');
    await writeFile(path.join(worktreeDir, 'f.txt'), 'a\nB\nc\nNEW\n');
    await writeFile(path.join(worktreeDir, 'staged.txt'), 'p\nq\n');
    git(worktreeDir, 'add', 'staged.txt');
    worktree = { dir: worktreeDir, ctx: createNodeContext({ workDir: worktreeDir }) };

    // Deep ancestry: stable.txt committed once, then a sibling file churns for
    // several commits — stable.txt's tree entry is TREESAME across the whole span,
    // pinning that the skip still walks to the deep root with correct content.
    const deepAncestryDir = await makeRepo('deep-ancestry');
    await commitContent(deepAncestryDir, 'stable.txt', 'stable1\nstable2\n');
    for (let i = 0; i < 6; i += 1) {
      await commitContent(deepAncestryDir, 'churn.txt', `churn${i}\n`);
    }
    deepAncestry = { dir: deepAncestryDir, ctx: createNodeContext({ workDir: deepAncestryDir }) };

    // `-s ours` merge: side edits f.txt, main also edits f.txt, then main merges side
    // with `-s ours` — the merge tree equals main's tree, so f.txt is TREESAME to the
    // first parent and the side edit never surfaces. Pins the first-parent-TREESAME
    // short-circuit (the side parent is never descended).
    const oursMergeDir = await makeRepo('ours-merge');
    await commitContent(oursMergeDir, 'f.txt', 'base1\nbase2\n');
    git(oursMergeDir, 'checkout', '-q', '-b', 'side');
    await commitContent(oursMergeDir, 'f.txt', 'side1\nbase2\n');
    git(oursMergeDir, 'checkout', '-q', 'main');
    await commitContent(oursMergeDir, 'f.txt', 'base1\nmain2\n');
    clock += 60;
    runGit(['-C', oursMergeDir, 'merge', '-s', 'ours', '-q', '--no-edit', 'side'], {
      env: datedEnv(clock),
    });
    oursMerge = { dir: oursMergeDir, ctx: createNodeContext({ workDir: oursMergeDir }) };

    // A 5-line file rewritten twice (b0 all lines, b1 rewrites line 2, b2
    // rewrites line 4) — the fixture the -L window/clamp/swap/refusal rows
    // below are pinned against.
    const rangeMatrixDir = await makeRepo('range-matrix');
    await commitContent(rangeMatrixDir, 'f.txt', 'a\nb\nc\nd\ne\n');
    // Captured before later commits shift HEAD — blame's `rev` resolves refs
    // and oids, not gitrevisions ancestry syntax like `HEAD~2`.
    rangeMatrixBase = git(rangeMatrixDir, 'rev-parse', 'HEAD').trim();
    await commitContent(rangeMatrixDir, 'f.txt', 'a\nB\nc\nd\ne\n');
    await commitContent(rangeMatrixDir, 'f.txt', 'a\nB\nc\nD\ne\n');
    rangeMatrix = { dir: rangeMatrixDir, ctx: createNodeContext({ workDir: rangeMatrixDir }) };

    // A committed empty file — pins the -L empty-file refusal and the
    // no-range empty-file success (no output, exit 0) side by side.
    const emptyFileDir = await makeRepo('empty-file');
    await commitContent(emptyFileDir, 'e.txt', '');
    emptyFile = { dir: emptyFileDir, ctx: createNodeContext({ workDir: emptyFileDir }) };

    // Fan-out: one delete, three adds with the identical bytes in one commit —
    // git blame's single_follow means every copy blames back to Foo.txt.
    const fanOutDir = await makeRepo('fan-out');
    await commitContent(fanOutDir, 'Foo.txt', 'l1\nl2\n');
    git(fanOutDir, 'rm', '-q', 'Foo.txt');
    await writeFile(path.join(fanOutDir, 'A.txt'), 'l1\nl2\n');
    await writeFile(path.join(fanOutDir, 'B.txt'), 'l1\nl2\n');
    await writeFile(path.join(fanOutDir, 'C.txt'), 'l1\nl2\n');
    git(fanOutDir, 'add', '-A');
    clock += 60;
    runGit(['-C', fanOutDir, 'commit', '-q', '-m', 'fan-out copy'], { env: datedEnv(clock) });
    fanOut = { dir: fanOutDir, ctx: createNodeContext({ workDir: fanOutDir }) };

    // Inexact competition: one delete, two adds each keeping a different share
    // of its content — single_follow pins each add to its OWN blame lookup,
    // so the less similar add still follows a.txt (not the sibling's add).
    const inexactCompetitionDir = await makeRepo('inexact-competition');
    const original = `${Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n')}\n`;
    await commitContent(inexactCompetitionDir, 'a.txt', original);
    git(inexactCompetitionDir, 'rm', '-q', 'a.txt');
    const bContent = `${[...Array.from({ length: 8 }, (_, i) => `l${i + 1}`), 'XX', 'YY'].join('\n')}\n`;
    const cContent = `${[...Array.from({ length: 9 }, (_, i) => `l${i + 1}`), 'ZZ'].join('\n')}\n`;
    await writeFile(path.join(inexactCompetitionDir, 'b.txt'), bContent);
    await writeFile(path.join(inexactCompetitionDir, 'c.txt'), cContent);
    git(inexactCompetitionDir, 'add', '-A');
    clock += 60;
    runGit(['-C', inexactCompetitionDir, 'commit', '-q', '-m', 'inexact competition'], {
      env: datedEnv(clock),
    });
    inexactCompetition = {
      dir: inexactCompetitionDir,
      ctx: createNodeContext({ workDir: inexactCompetitionDir }),
    };

    // Basename competition: a delete sharing the destination's basename loses
    // the raw similarity score to a differently-named delete, yet the
    // basename pass pairs it anyway (git's rename detection prefers a
    // matching basename over a higher-scoring competitor) — single_follow
    // must resolve to the SAME source diff's own rename detection would.
    const basenameCompetitionDir = await makeRepo('basename-competition');
    const basenameLine = (i: number, edited: boolean): string =>
      edited ? `edited line ${i}` : `body line ${i}`;
    const basenameContent = (editedCount: number): string =>
      `${Array.from({ length: 20 }, (_, i) => basenameLine(i, i < editedCount)).join('\n')}\n`;
    await mkdir(path.join(basenameCompetitionDir, 'a'), { recursive: true });
    await writeFile(path.join(basenameCompetitionDir, 'a', 'foo.c'), basenameContent(4));
    await writeFile(path.join(basenameCompetitionDir, 'a', 'bar.c'), basenameContent(1));
    git(basenameCompetitionDir, 'add', '-A');
    clock += 60;
    runGit(['-C', basenameCompetitionDir, 'commit', '-q', '-m', 'add a/foo.c and a/bar.c'], {
      env: datedEnv(clock),
    });
    git(basenameCompetitionDir, 'rm', '-r', '-q', 'a');
    await mkdir(path.join(basenameCompetitionDir, 'b'), { recursive: true });
    await writeFile(path.join(basenameCompetitionDir, 'b', 'foo.c'), basenameContent(0));
    git(basenameCompetitionDir, 'add', '-A');
    clock += 60;
    runGit(['-C', basenameCompetitionDir, 'commit', '-q', '-m', 'move to b/foo.c'], {
      env: datedEnv(clock),
    });
    basenameCompetition = {
      dir: basenameCompetitionDir,
      ctx: createNodeContext({ workDir: basenameCompetitionDir }),
    };
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await Promise.all(
      [
        linear,
        prepend,
        merged,
        renamed,
        worktree,
        deepAncestry,
        oursMerge,
        rangeMatrix,
        emptyFile,
        fanOut,
        inexactCompetition,
        basenameCompetition,
      ].map((r) => rm(r.dir, { recursive: true, force: true })),
    );
  });

  interface BlameScenario {
    readonly label: string;
    readonly fixture: () => { dir: string; ctx: Context };
    readonly file: string;
    readonly worktreeMode?: boolean;
    readonly range?: { start: number; end: number };
  }

  // Every row reconstructs `git blame --porcelain` from tsgit's structured
  // `BlameResult` and byte-compares; the fixture, target file, `-L` range, and
  // HEAD-vs-worktree mode vary per row (ADR-approved: the consuming git args
  // ride along with the fixture, same journey/oracle throughout).
  const BLAME_PORCELAIN_MATRIX: ReadonlyArray<BlameScenario> = [
    { label: 'linear history', fixture: () => linear, file: 'f.txt' },
    { label: 'a prepend shift', fixture: () => prepend, file: 'f.txt' },
    { label: 'a clean merge', fixture: () => merged, file: 'f.txt' },
    { label: 'a followed rename', fixture: () => renamed, file: 'renamed.txt' },
    {
      label: 'an -L range',
      fixture: () => linear,
      file: 'f.txt',
      range: { start: 2, end: 3 },
    },
    {
      label: 'a dirty working tree (bare)',
      fixture: () => worktree,
      file: 'f.txt',
      worktreeMode: true,
    },
    {
      label: 'a staged-new file (bare)',
      fixture: () => worktree,
      file: 'staged.txt',
      worktreeMode: true,
    },
    {
      label: 'a worktree -L range spanning committed and uncommitted lines',
      fixture: () => worktree,
      file: 'f.txt',
      worktreeMode: true,
      range: { start: 1, end: 2 },
    },
    {
      label: 'a worktree -L window whose ends are uncommitted around a committed line',
      fixture: () => worktree,
      file: 'f.txt',
      worktreeMode: true,
      range: { start: 2, end: 4 },
    },
    {
      label: 'an unchanged file across deep ancestry',
      fixture: () => deepAncestry,
      file: 'stable.txt',
    },
    {
      label: 'a -s ours first-parent-TREESAME merge',
      fixture: () => oursMerge,
      file: 'f.txt',
    },
    {
      label: 'an -L window over a middle rewrite',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 2, end: 4 },
    },
    {
      label: 'an -L clamp beyond the last line',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 3, end: 100 },
    },
    {
      label: 'inverted -L bounds swapped into a forward window',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 4, end: 2 },
    },
    {
      label: 'inverted -L bounds swapped into a window reaching the last line',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 5, end: 3 },
    },
    {
      label: 'a single-line -L window',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 3, end: 3 },
    },
    {
      label: 'an empty file with no range',
      fixture: () => emptyFile,
      file: 'e.txt',
    },
    {
      label: 'a followed rename narrowed to a single -L line',
      fixture: () => renamed,
      file: 'renamed.txt',
      range: { start: 1, end: 1 },
    },
    { label: 'a fan-out copy (first in path order)', fixture: () => fanOut, file: 'A.txt' },
    { label: 'a fan-out copy (second)', fixture: () => fanOut, file: 'B.txt' },
    { label: 'a fan-out copy (third)', fixture: () => fanOut, file: 'C.txt' },
    {
      label: 'the less similar of two competing adds',
      fixture: () => inexactCompetition,
      file: 'b.txt',
    },
    {
      label: 'the more similar of two competing adds',
      fixture: () => inexactCompetition,
      file: 'c.txt',
    },
    {
      label: 'a rename source chosen by a matching basename over a higher-scoring competitor',
      fixture: () => basenameCompetition,
      file: 'b/foo.c',
    },
  ];

  describe('Given the blame-porcelain fixture matrix, When blame runs for each scenario', () => {
    it.each(BLAME_PORCELAIN_MATRIX)(
      'Then $label reconstructs git blame --porcelain',
      async ({ fixture, file, worktreeMode, range }) => {
        // Arrange
        const { dir, ctx } = fixture();
        const gitArgs = range ? ['-L', `${range.start},${range.end}`] : [];

        // Act
        const ours = renderPorcelain(
          await blame(ctx, file, {
            ...(worktreeMode ? { worktree: true } : {}),
            ...(range ? { range } : {}),
          }),
        );

        // Assert
        if (worktreeMode) {
          expect(scrubNow(ours)).toBe(scrubNow(gitPorcelainWorktree(dir, file, ...gitArgs)));
        } else {
          expect(ours).toBe(gitPorcelain(dir, file, ...gitArgs));
        }
      },
    );
  });

  interface BlameRefusalScenario {
    readonly label: string;
    readonly fixture: () => { dir: string; ctx: Context };
    readonly file: string;
    readonly range: { start: number; end: number };
    readonly rev?: () => string;
    readonly gitPattern: RegExp;
    readonly reason: string;
  }

  // Every row runs the same -L window through real git and tsgit and asserts
  // both refuse: git with a `fatal:` line matching `gitPattern` and exit 128,
  // tsgit with `INVALID_OPTION` carrying the exact `reason`.
  const BLAME_REFUSAL_MATRIX: ReadonlyArray<BlameRefusalScenario> = [
    {
      label: 'a start beyond the file length',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 6, end: 7 },
      gitPattern: /file f\.txt has only 5 lines/,
      reason: 'file has only 5 lines',
    },
    {
      label: 'a start of zero',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 0, end: 3 },
      gitPattern: /invalid line number: 0/,
      reason: 'invalid line number: 0',
    },
    {
      label: 'a negative start',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: -1, end: 3 },
      gitPattern: /invalid line number: -1/,
      reason: 'invalid line number: -1',
    },
    {
      label: 'an end of zero at an older revision',
      fixture: () => rangeMatrix,
      file: 'f.txt',
      range: { start: 1, end: 0 },
      rev: () => rangeMatrixBase,
      gitPattern: /invalid line number: 0/,
      reason: 'invalid line number: 0',
    },
    {
      label: 'an empty file',
      fixture: () => emptyFile,
      file: 'e.txt',
      range: { start: 1, end: 1 },
      gitPattern: /file e\.txt has only 0 lines/,
      reason: 'file has only 0 lines',
    },
  ];

  describe('Given the blame -L refusal matrix, When both tools are asked for an invalid range', () => {
    it.each(BLAME_REFUSAL_MATRIX)(
      'Then $label refuses with a matching fatal message and exit 128',
      async ({ fixture, file, range, rev, gitPattern, reason }) => {
        // Arrange
        const { dir, ctx } = fixture();
        const revArg = rev?.() ?? 'HEAD';

        // Act — git
        const gitResult = tryRunGitWithExit(
          ['-C', dir, 'blame', '-L', `${range.start},${range.end}`, revArg, '--', file],
          { env: runGitEnv() },
        );

        // Assert — git
        expect(gitResult.exitCode).toBe(128);
        expect(gitResult.stderr).toMatch(gitPattern);

        // Act + Assert — tsgit
        await expect(blame(ctx, file, { rev: revArg, range })).rejects.toMatchObject({
          data: { code: 'INVALID_OPTION', option: '-L', reason },
        });
      },
    );
  });
});

describe.skipIf(!GIT_AVAILABLE)('blame equal-date merge parents (interop)', () => {
  const SHARED_EPOCH = 1_700_000_000;
  let dir: string;
  let merge: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-blame-equal-date-'));
    git(dir, 'init', '-q', '-b', 'main');
    const env = datedEnv(SHARED_EPOCH);
    const treeOf = (content: string): string => {
      const blob = runGit(['-C', dir, 'hash-object', '-w', '--stdin'], { input: content }).trim();
      return runGit(['-C', dir, 'mktree'], { input: `100644 blob ${blob}\tf\n` }).trim();
    };
    const commit = (tree: string, parents: ReadonlyArray<string>, message: string): string =>
      runGit(
        ['-C', dir, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message],
        {
          env,
        },
      ).trim();
    const base = treeOf('1\n2\n3\n');
    const pa = commit(base, [], 'pa');
    const pb = commit(base, [], 'pb');
    const a = commit(treeOf('A\n2\n3\n'), [pa], 'a');
    const b = commit(treeOf('1\n2\nB\n'), [pb], 'b');
    const [low, high] = a < b ? [a, b] : [b, a];
    merge = commit(treeOf('A\n2\nB\n'), [high, low], 'm');
    for (const missing of [pa, pb]) {
      await rm(path.join(dir, '.git', 'objects', missing.slice(0, 2), missing.slice(2)));
    }
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('Given a merge of two equal-date parents whose own parents are missing', () => {
    describe('When both tools blame through the merge', () => {
      it('Then tsgit blames past the unreadable parents and warns as git does', async () => {
        // Arrange
        const warnings: string[] = [];
        const ctx: Context = {
          ...createNodeContext({ workDir: dir }),
          logger: { warn: (message) => warnings.push(message) },
        };
        const gitResult = tryRunGitWithExit(['-C', dir, 'blame', '--porcelain', merge, '--', 'f'], {
          env: runGitEnv(),
        });
        const unreadable = [...gitResult.stderr.matchAll(/error: (Could not read [0-9a-f]{40})/g)]
          .map((match) => match[1])
          .filter((message, at, all) => all.indexOf(message) === at);

        // Act
        const result = await blame(ctx, 'f', { rev: merge });

        // Assert
        expect(gitResult.exitCode).toBe(0);
        expect(renderPorcelain(result)).toBe(gitResult.stdout);
        expect(warnings).toEqual(unreadable);
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('blame under diff.indentHeuristic (interop)', () => {
  const BASE = 'x\n\nf {\na\n}\n';
  const TWIN_ADDED = 'x\n\nf {\nb\n}\n\nf {\na\n}\n';
  const dirs: string[] = [];

  /** `TWIN_ADDED` over `BASE`, committed or left in the work tree. */
  const twinRepo = async (committed: boolean): Promise<string> => {
    const dir = await makeRepo('indent-heuristic');
    dirs.push(dir);
    await commitContent(dir, 'f.txt', BASE);
    if (committed) await commitContent(dir, 'f.txt', TWIN_ADDED);
    else await writeFile(path.join(dir, 'f.txt'), TWIN_ADDED);
    return dir;
  };

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe.each([
    { setting: 'unset', value: undefined },
    { setting: 'false', value: 'false' },
    { setting: 'true', value: 'true' },
  ])('Given diff.indentHeuristic $setting and a block added above its twin', ({ value }) => {
    describe('When both tools blame the file', () => {
      it.each([
        { state: 'committed', committed: true },
        { state: 'uncommitted', committed: false },
      ])(
        'Then tsgit reconstructs git blame --porcelain for the $state block',
        async ({ committed }) => {
          // Arrange
          const dir = await twinRepo(committed);
          if (value !== undefined) git(dir, 'config', 'diff.indentHeuristic', value);
          const ctx = createNodeContext({ workDir: dir });
          const expected = committed
            ? gitPorcelain(dir, 'f.txt')
            : gitPorcelainWorktree(dir, 'f.txt');

          // Act
          const result = await blame(ctx, 'f.txt', committed ? {} : { worktree: true });

          // Assert
          expect(scrubNow(renderPorcelain(result))).toBe(scrubNow(expected));
        },
      );
    });
  });
});

const COMMIT_TEXT_BLAMES = [
  { label: 'a commit with an ISO-8859-1 header', build: cleanHistory('header') },
  { label: 'a raw commit that is not UTF-8', build: cleanHistory('raw') },
  { label: 'a UTF-8 commit', build: utf8CleanHistory },
];

describe.skipIf(!GIT_AVAILABLE)('blame interop — commit text', () => {
  afterAll(() => {
    disposeStops();
  });

  describe.each(COMMIT_TEXT_BLAMES)('Given a line from $label', ({ build }) => {
    let dir = '';

    beforeAll(() => {
      dir = buildTwins(build).ours;
    }, SETUP_TIMEOUT);

    describe('When blame runs on its file', () => {
      it('Then it reconstructs the bytes of git blame --porcelain', async () => {
        // Arrange
        const ctx = createNodeContext({ workDir: dir });
        const sut = blame;

        // Act
        const result = await sut(ctx, 'a');

        // Assert
        const theirs = runGitBytes(['-C', dir, 'blame', '--porcelain', 'HEAD', '--', 'a']);
        expectSameBytes(encodeEscaped(renderPorcelain(result)), theirs);
      });
    });
  });
});
