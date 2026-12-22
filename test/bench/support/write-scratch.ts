/**
 * Bench-native scratch-repo factory for the write benches (`commit`, `add`,
 * `merge`) and the whitespace drop-pass fixture. Builds a deterministic repo
 * via the library's own structured API through the bench-resolvable
 * `../../src/index.node.ts` entry (unlike the profiling factory, no dynamic
 * dist-import is needed here: `test:bench` runs against the source tree
 * directly). Mirrors `tooling/profile-scratch-repo.ts`'s three topologies.
 * `git` is spawned only for the optional packed whitespace-pairs variant
 * (`git repack -ad`), always with an isolated, scrubbed environment.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { acquireIndexLock } from '../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../src/application/primitives/read-index.js';
import type { IndexEntry } from '../../../src/domain/git-index/index.js';
import type { AuthorIdentity, ObjectId } from '../../../src/domain/objects/index.js';
import { openRepository } from '../../../src/index.node.js';
import type { Repository } from '../../../src/repository.js';
import { copyFixtureToScratch, removeSync } from './fixture-scratch.js';

const execFileAsync = promisify(execFile);

/** Pinned identity, reused across the module so every scratch commit is byte-stable. */
export const SCRATCH_AUTHOR: AuthorIdentity = {
  name: 'bench',
  email: 'bench@tsgit.invalid',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

export type ScratchRepo = {
  readonly cwd: string;
  readonly repo: Repository;
  /** For a bench scenario's `teardown`, which tinybench fires without awaiting. */
  disposeSync(): void;
};

// The directory goes synchronously; the handle close may float — process
// exit closes it too, and its failure is reported rather than lost.
const disposeScratchSync = (cwd: string, repo: Repository) => (): void => {
  removeSync(cwd);
  void repo.dispose().catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[bench] could not close ${cwd}: ${reason}\n`);
  });
};

/** `mkdtemp → openRepository → repo.init()` — the shared preamble every builder needs. */
const newScratch = async (): Promise<ScratchRepo> => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'tsgit-bench-scratch-'));
  const repo = await openRepository({ cwd });
  await repo.init();
  return { cwd, repo, disposeSync: disposeScratchSync(cwd, repo) };
};

/** Stages one small file, ready for the measured `commit` call. */
export const buildCommitScratch = async (): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  await writeFile(path.join(scratch.cwd, 'a.txt'), 'a\n');
  await scratch.repo.add(['a.txt']);
  return scratch;
};

/**
 * `fileCount` freshly committed small files, all loose (never packed) — the
 * reachable-loose-object shape `maintenance`'s `gc` task repacks on a plain
 * (non-partial-clone) repository. One flat commit, not `fileCount` separate
 * ones: gc's cost is driven by object count, not commit-graph depth.
 */
export const buildManyLooseObjectsScratch = async (fileCount: number): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  const { cwd, repo } = scratch;
  for (let i = 0; i < fileCount; i += 1) {
    await writeFile(path.join(cwd, `f${i.toString().padStart(6, '0')}.txt`), `payload ${i}\n`);
  }
  await repo.add([], { all: true });
  await repo.commit({ message: 'seed', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });
  return scratch;
};

/** Writes unstaged working-tree files, ready for the measured `add --all` call. */
export const buildAddScratch = async (): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  await writeFile(path.join(scratch.cwd, 'a.txt'), 'a\n');
  await writeFile(path.join(scratch.cwd, 'b.txt'), 'b\n');
  return scratch;
};

const NESTED_DIR_COUNT = 8;
const PAYLOAD_REPEAT = 8;

/**
 * Many unstaged files spread across nested directories — enough independent
 * hash-and-write units for `add --all`'s bounded staging pool to overlap
 * work. The fixture writes land in parallel so the build costs wall-clock
 * proportional to the pool, not one round trip per file.
 */
export const buildAddManyScratch = async (fileCount: number): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  const { cwd } = scratch;
  await Promise.all(
    Array.from({ length: NESTED_DIR_COUNT }, (_, dir) =>
      mkdir(path.join(cwd, `dir${dir}`, 'nested'), { recursive: true }),
    ),
  );
  await Promise.all(
    Array.from({ length: fileCount }, (_, i) => {
      const dir = `dir${i % NESTED_DIR_COUNT}`;
      const leaf = i % 2 === 0 ? dir : path.join(dir, 'nested');
      return writeFile(
        path.join(cwd, leaf, `f${i.toString().padStart(4, '0')}.txt`),
        `payload ${i}\n`.repeat(PAYLOAD_REPEAT),
      );
    }),
  );
  return scratch;
};

/**
 * Two branches diverging by one disjoint-file commit each (root → side edits
 * `b.txt`, main edits `a.txt`), HEAD left on `main` — ready for the measured
 * `merge.run({ rev: 'side' })` call to produce a true (non-fast-forward) merge.
 */
export const buildMergeScratch = async (): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  const { cwd, repo } = scratch;

  await writeFile(path.join(cwd, 'a.txt'), 'a\n');
  await writeFile(path.join(cwd, 'b.txt'), 'b\n');
  await repo.add(['a.txt', 'b.txt']);
  await repo.commit({ message: 'root', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });

  await repo.branch.create({ name: 'side' });
  await repo.checkout({ rev: 'side' });
  await writeFile(path.join(cwd, 'b.txt'), 'b-side\n');
  await repo.add(['b.txt']);
  await repo.commit({ message: 'side', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });

  await repo.checkout({ rev: 'main' });
  await writeFile(path.join(cwd, 'a.txt'), 'a-main\n');
  await repo.add(['a.txt']);
  await repo.commit({ message: 'main', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });

  return scratch;
};

/** Linear commits under the fork, deep enough that the every-base walk paints well past its first base. */
export const MERGE_HISTORY_DEPTH = 200;

export type MergeTips = {
  readonly scratch: ScratchRepo;
  readonly mainTip: ObjectId;
  readonly sideTip: ObjectId;
};

const commitFile = async (
  { cwd, repo }: ScratchRepo,
  file: string,
  content: string,
): Promise<ObjectId> => {
  await writeFile(path.join(cwd, file), content);
  await repo.add([file]);
  const { id } = await repo.commit({
    message: content,
    author: SCRATCH_AUTHOR,
    committer: SCRATCH_AUTHOR,
  });
  return id;
};

const buildSharedHistory = async (scratch: ScratchRepo): Promise<void> => {
  await commitFile(scratch, 'a.txt', 'a\n');
  await commitFile(scratch, 'b.txt', 'b\n');
  for (let i = 0; i < MERGE_HISTORY_DEPTH; i++) await commitFile(scratch, 'c.txt', `c${i}\n`);
  await scratch.repo.branch.create({ name: 'side' });
};

const mergeCrossing = async ({ repo }: ScratchRepo, rev: ObjectId): Promise<void> => {
  await repo.merge.run({
    rev,
    fastForward: 'never',
    author: SCRATCH_AUTHOR,
    committer: SCRATCH_AUTHOR,
  });
};

const buildDivergedTips = async (scratch: ScratchRepo, crissCross: boolean): Promise<MergeTips> => {
  const { repo } = scratch;
  await buildSharedHistory(scratch);
  await repo.checkout({ rev: 'side' });
  const sideFork = await commitFile(scratch, 's.txt', 's\n');
  await repo.checkout({ rev: 'main' });
  const mainFork = await commitFile(scratch, 'm.txt', 'm\n');
  if (crissCross) {
    await mergeCrossing(scratch, sideFork);
    await repo.checkout({ rev: 'side' });
    await mergeCrossing(scratch, mainFork);
    await repo.checkout({ rev: 'main' });
  }
  const mainTip = await commitFile(scratch, 'a.txt', 'a-main\n');
  await repo.checkout({ rev: 'side' });
  const sideTip = await commitFile(scratch, 'b.txt', 'b-side\n');
  await repo.checkout({ rev: 'main' });
  return { scratch, mainTip, sideTip };
};

/**
 * Deep shared history, then two branches that merge each other's fork commit
 * (the criss-cross, two bases) and edit disjoint files — HEAD on `main`, ready
 * for the measured `merge.run({ rev: 'side' })`. Git merges it clean.
 */
export const buildCrissCrossMergeScratch = async (): Promise<MergeTips> =>
  buildDivergedTips(await newScratch(), true);

/** Same history depth, files and edits as the criss-cross scratch, with one merge base. */
export const buildSingleBaseMergeScratch = async (): Promise<MergeTips> =>
  buildDivergedTips(await newScratch(), false);

const WHITESPACE_PAIRS_DIRECTORY_DIVISOR = 50;

/** ~50-byte Java class source, deterministic per index. */
const javaClassSource = (i: number): string =>
  `package a;\npublic class C${i} {\n  int f${i} = ${i};\n}\n`;

/**
 * Whitespace-only rewrite: doubles every single space. Never moves a
 * non-space byte, so it is a pure `-w` / `ignoreWhitespace` change under
 * every mode.
 */
const doubleSpaces = (source: string): string => source.replace(/ /g, '  ');

// Isolated, deliberately non-existent HOME so a spawned `git repack` never
// reads (or is steered by) the developer's global/system config — same
// isolation class as the interop suite's `runGitEnv()`, reimplemented here
// because bench code does not import test/integration helpers.
const ISOLATED_GIT_HOME = path.join(os.tmpdir(), 'tsgit-bench-scratch-nonexistent-home');

/**
 * Env for spawning `git repack`: every `GIT_*` var stripped (a husky hook or
 * a parent `git` process can export `GIT_DIR`, which overrides `-C`), plus
 * an isolated `HOME` and `GIT_CONFIG_NOSYSTEM=1` so ambient config can never
 * change the repack's observable behaviour.
 */
const scratchGitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_')) continue;
    if (value !== undefined) env[key] = value;
  }
  env.HOME = ISOLATED_GIT_HOME;
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
};

const repackScratch = async (cwd: string): Promise<void> => {
  await execFileAsync('git', ['-C', cwd, 'repack', '-ad', '--quiet'], { env: scratchGitEnv() });
};

export interface WhitespacePairsScratchOptions {
  /** File count, spread over `fileCount / 50` directories. Default 2,500. */
  readonly fileCount?: number;
  /** Repack (`git repack -ad`) after the second commit — the realistic
   *  megarepo shape; spawns `git`. Default `false` (loose, as committed). */
  readonly packed?: boolean;
}

/**
 * A scratch repo of `fileCount` small Java-class files spread over
 * `fileCount / 50` directories, committed once, then rewritten
 * whitespace-only (every space doubled) and committed again — the
 * many-small-modified-pairs shape the whitespace drop-pass predicate is
 * built for. Built through the library's own API into a fresh `mkdtemp`
 * directory; never touches the shared `~/.cache/tsgit-bench` fixture other
 * benches share.
 */
export const buildWhitespacePairsScratch = async (
  options: WhitespacePairsScratchOptions = {},
): Promise<ScratchRepo> => {
  const fileCount = options.fileCount ?? 2_500;
  const dirCount = Math.max(1, Math.floor(fileCount / WHITESPACE_PAIRS_DIRECTORY_DIVISOR));
  const scratch = await newScratch();
  const { cwd, repo } = scratch;
  const relPath = (i: number): string => path.join(`d${i % dirCount}`, `C${i}.java`);

  for (let dir = 0; dir < dirCount; dir++) {
    await mkdir(path.join(cwd, `d${dir}`), { recursive: true });
  }
  for (let i = 0; i < fileCount; i++) {
    await writeFile(path.join(cwd, relPath(i)), javaClassSource(i));
  }
  await repo.add([], { all: true });
  await repo.commit({ message: 'initial', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });

  for (let i = 0; i < fileCount; i++) {
    await writeFile(path.join(cwd, relPath(i)), doubleSpaces(javaClassSource(i)));
  }
  await repo.add([], { all: true });
  await repo.commit({
    message: 'whitespace-only',
    author: SCRATCH_AUTHOR,
    committer: SCRATCH_AUTHOR,
  });

  if (options.packed === true) await repackScratch(cwd);
  return scratch;
};

/**
 * `modified` committed files rewritten in the working tree plus `untracked`
 * new files — the dirty shape one `stash push --include-untracked` + `pop`
 * round trip restores after every iteration.
 */
export const buildStashScratch = async (
  modified: number,
  untracked: number,
): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  const { cwd, repo } = scratch;
  const trackedPath = (i: number): string => path.join(cwd, `tracked${i}.txt`);
  for (let i = 0; i < modified; i += 1) await writeFile(trackedPath(i), `base ${i}\n`);
  await repo.add([], { all: true });
  await repo.commit({ message: 'seed', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });
  for (let i = 0; i < modified; i += 1) await writeFile(trackedPath(i), `changed ${i}\n`);
  for (let i = 0; i < untracked; i += 1) {
    await writeFile(path.join(cwd, `untracked${i}.txt`), `new ${i}\n`);
  }
  return scratch;
};

const WIDE_COMMIT_DIRECTORY_COUNT = 500;
const WIDE_COMMIT_FILES_PER_DIRECTORY = 4;
const LITERAL_ADD_FILES_PER_DIRECTORY = 5;
const CHECKOUT_BRANCH_ROOT = 'root';
const CHECKOUT_BRANCH_TIP = 'tip';
const CHECKOUT_BRANCH_MIXED = 'mixed';
const CHECKOUT_ADDED_FILE_INDEX = WIDE_COMMIT_FILES_PER_DIRECTORY;

/** Repo-relative path of file `fileIndex` under directory `dirIndex` (`dNNN/sub/fK.txt`). */
export const wideFilePath = (dirIndex: number, fileIndex: number): string =>
  path.posix.join(`d${dirIndex.toString().padStart(3, '0')}`, 'sub', `f${fileIndex}.txt`);

const ensureSubDirectories = async (cwd: string, directories: number): Promise<void> => {
  await Promise.all(
    Array.from({ length: directories }, (_, dir) =>
      mkdir(path.dirname(path.join(cwd, wideFilePath(dir, 0))), { recursive: true }),
    ),
  );
};

/** Writes `fileIndexes` of every directory in parallel; `payload` makes the content deterministic. */
const writeWideFiles = async (
  cwd: string,
  directories: number,
  fileIndexes: ReadonlyArray<number>,
  payload: string,
): Promise<void> => {
  await Promise.all(
    Array.from({ length: directories }, (_, dir) => dir).flatMap((dir) =>
      fileIndexes.map((file) =>
        writeFile(path.join(cwd, wideFilePath(dir, file)), `${payload} ${dir}/${file}\n`),
      ),
    ),
  );
};

const indexRange = (count: number): ReadonlyArray<number> =>
  Array.from({ length: count }, (_, i) => i);

const commitAll = async ({ repo }: ScratchRepo, message: string): Promise<void> => {
  await repo.add([], { all: true });
  await repo.commit({ message, author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });
};

/** `directories` × `filesPerDirectory` files (dNNN/sub/fK.txt), added and committed once. */
export const buildWideCommitScratch = async (
  directories: number,
  filesPerDirectory: number,
): Promise<ScratchRepo> => {
  const scratch = await newScratch();
  await ensureSubDirectories(scratch.cwd, directories);
  await writeWideFiles(scratch.cwd, directories, indexRange(filesPerDirectory), 'seed');
  await commitAll(scratch, 'seed');
  return scratch;
};

/** `fileCount` tracked files across nested directories, committed; returns their paths too. */
export const buildLiteralAddScratch = async (
  fileCount: number,
): Promise<ScratchRepo & { readonly paths: ReadonlyArray<string> }> => {
  const directories = Math.ceil(fileCount / LITERAL_ADD_FILES_PER_DIRECTORY);
  const scratch = await buildWideCommitScratch(directories, LITERAL_ADD_FILES_PER_DIRECTORY);
  const paths = indexRange(fileCount).map((i) =>
    wideFilePath(
      Math.floor(i / LITERAL_ADD_FILES_PER_DIRECTORY),
      i % LITERAL_ADD_FILES_PER_DIRECTORY,
    ),
  );
  return Object.assign(scratch, { paths });
};

const switchTo = async ({ repo }: ScratchRepo, name: string): Promise<void> => {
  await repo.branch.create({ name });
  await repo.checkout({ rev: name });
};

const commitTipBranch = async (scratch: ScratchRepo): Promise<void> => {
  await switchTo(scratch, CHECKOUT_BRANCH_TIP);
  await writeWideFiles(scratch.cwd, WIDE_COMMIT_DIRECTORY_COUNT, [0], 'tip');
  await commitAll(scratch, 'tip');
  await scratch.repo.checkout({ rev: CHECKOUT_BRANCH_ROOT });
};

const commitMixedBranch = async (scratch: ScratchRepo): Promise<void> => {
  const { cwd, repo } = scratch;
  await switchTo(scratch, CHECKOUT_BRANCH_MIXED);
  await writeWideFiles(cwd, WIDE_COMMIT_DIRECTORY_COUNT, [0, CHECKOUT_ADDED_FILE_INDEX], 'mixed');
  await Promise.all(
    indexRange(WIDE_COMMIT_DIRECTORY_COUNT).map((dir) => rm(path.join(cwd, wideFilePath(dir, 1)))),
  );
  await commitAll(scratch, 'mixed');
  await repo.checkout({ rev: CHECKOUT_BRANCH_ROOT });
};

/**
 * 500 dirs × 4 files committed as `root`; branch `tip` rewrites f0 of every dir (500 updates);
 * branch `mixed` (from root) rewrites f0, deletes f1 and adds f4 in every dir. HEAD left at `root`.
 */
export const buildCheckoutScratch = async (): Promise<ScratchRepo> => {
  const scratch = await buildWideCommitScratch(
    WIDE_COMMIT_DIRECTORY_COUNT,
    WIDE_COMMIT_FILES_PER_DIRECTORY,
  );
  await switchTo(scratch, CHECKOUT_BRANCH_ROOT);
  await commitTipBranch(scratch);
  await commitMixedBranch(scratch);
  return scratch;
};

/** The wide part of the start-refresh scratch: 750 directories × 4 files. */
export const START_REFRESH_FILES = 3_000;
const START_REFRESH_DIRECTORIES = 750;
const START_REFRESH_FILES_PER_DIRECTORY = 4;

const commitFiles = async (
  scratch: ScratchRepo,
  files: Readonly<Record<string, string>>,
  message: string,
): Promise<void> => {
  await Promise.all(
    Object.entries(files).map(([name, content]) =>
      writeFile(path.join(scratch.cwd, name), content),
    ),
  );
  await commitAll(scratch, message);
};

/**
 * `START_REFRESH_FILES` wide files plus `keep`, `c` and `t`, committed as `base`. Branch `u3` (from
 * `base`) rewrites `t`; `main` is `base` plus `later` (rewrites `c`); branch `ff` (from `main`)
 * adds `f`. HEAD is left on `main`.
 */
export const buildStartRefreshScratch = async (): Promise<ScratchRepo> => {
  const scratch = await buildWideCommitScratch(
    START_REFRESH_DIRECTORIES,
    START_REFRESH_FILES_PER_DIRECTORY,
  );
  const { repo } = scratch;
  await commitFiles(scratch, { keep: 'k\n', c: 'c\n', t: 't\n' }, 'base');
  await repo.branch.create({ name: 'base' });
  await switchTo(scratch, 'u3');
  await commitFiles(scratch, { t: 't3\n' }, 'u3');
  await repo.checkout({ rev: 'main' });
  await commitFiles(scratch, { c: 'later\n' }, 'later');
  await switchTo(scratch, 'ff');
  await commitFiles(scratch, { f: 'f\n' }, 'ff');
  await repo.checkout({ rev: 'main' });
  // A pick on a copy commits, and git's committer comes from `user.*`, which every copy carries.
  await repo.config.set({ key: 'user.name', value: SCRATCH_AUTHOR.name, scope: 'local' });
  await repo.config.set({ key: 'user.email', value: SCRATCH_AUTHOR.email, scope: 'local' });
  return scratch;
};

export type PoolShape = 'drifted' | 'flagged';

export interface SettledPool {
  readonly next: () => ScratchRepo;
  readonly teardown: () => void;
}

const SETTLE_DELAY_MS = 1_100;
const KEEP_TOUCHED = new Date('2020-01-01T00:00:00Z');

const withAssumeValid = (entry: IndexEntry): IndexEntry => ({
  ...entry,
  flags: { ...entry.flags, assumeValid: true },
});

/** A refresh skips an assume-valid entry without an `lstat`. */
const flagAssumeValid = async (scratch: ScratchRepo): Promise<void> => {
  const { ctx } = scratch.repo;
  const lock = await acquireIndexLock(ctx);
  try {
    const { entries } = await readIndex(ctx);
    await lock.commit(entries.map(withAssumeValid), 'update');
  } finally {
    await lock.release();
  }
};

const openPoolCopy = async (source: ScratchRepo): Promise<ScratchRepo> => {
  const copy = await copyFixtureToScratch(source.cwd);
  const repo = await openRepository({ cwd: copy.cwd });
  return { cwd: copy.cwd, repo, disposeSync: disposeScratchSync(copy.cwd, repo) };
};

const settle = async (copy: ScratchRepo, shape: PoolShape): Promise<void> => {
  await copy.repo.status();
  if (shape === 'flagged') await flagAssumeValid(copy);
  await utimes(path.join(copy.cwd, 'keep'), KEEP_TOUCHED, KEEP_TOUCHED);
};

/**
 * `size` copies of `source`, each with the stat data settled by a `status`, then `keep` touched:
 * same bytes, drifted stat. `'flagged'` also marks every entry assume-valid.
 */
export const buildSettledPool = async (
  source: ScratchRepo,
  size: number,
  shape: PoolShape,
): Promise<SettledPool> => {
  const copies: ScratchRepo[] = [];
  for (let i = 0; i < size; i += 1) copies.push(await openPoolCopy(source));
  // Later than every copy's writes, so the refresh write is not skipped as racily clean.
  await sleep(SETTLE_DELAY_MS);
  for (const copy of copies) await settle(copy, shape);
  let cursor = 0;
  let released = false;
  return {
    next: (): ScratchRepo => {
      const copy = copies[cursor];
      if (copy === undefined) throw new Error('start-refresh pool exhausted');
      cursor += 1;
      return copy;
    },
    teardown: (): void => {
      if (released) return;
      released = true;
      for (const copy of copies) copy.disposeSync();
    },
  };
};

/** The remaining commits a sequence stop leaves behind in the abbreviated-todo bench. */
export const SEQUENCER_TODO_COMMITS = 1_000;

export interface PackedHistoryScratch {
  readonly scratch: ScratchRepo;
  /** The commits' ids and subjects, oldest first. */
  readonly commits: ReadonlyArray<{ readonly id: ObjectId; readonly subject: string }>;
}

/** `count` linear commits on one file, then repacked: every id resolves through a pack. */
export const buildPackedHistoryScratch = async (count: number): Promise<PackedHistoryScratch> => {
  const scratch = await newScratch();
  const commits: Array<{ id: ObjectId; subject: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const subject = `c${i}\n`;
    commits.push({ id: await commitFile(scratch, 'c.txt', subject), subject });
  }
  await repackScratch(scratch.cwd);
  return { scratch, commits };
};
