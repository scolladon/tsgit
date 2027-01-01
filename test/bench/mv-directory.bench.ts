/**
 * Bench scenario: `mv` of a directory of 5,000 tracked files, against the same move with its
 * presence read answered from memory plus the 50 directory listings no implementation can
 * avoid. tsgit-only: there is no comparable baseline library.
 *
 * Each call renames the directory and the next one renames it back, so both scenarios do the
 * same work. The floor is the same call, its `readdir` and `lstat` beneath the source answered
 * from a map, plus one `readdirSync` with file types per directory.
 *
 * Measured 2026-12-31 on an Apple M3 Pro laptop, macOS, Node 22, load average near 6; median
 * sample of each run, median of three runs:
 *   mv                               36.92 ms
 *   floor                            38.47 ms
 *   mv with one `lstat` per member   45.99 ms
 *
 * The figure is `mv / floor`, the two medians of one run: the floor alone moved by 16% between
 * runs (35.68 to 41.30 ms). It reads 0.97 (0.93 to 0.99 over six runs), and 1.07 (1.05 to 1.09
 * over three) with one `lstat` per member in place of the listings. The limit between them is
 * 1.02. The second figure is the smaller for the floor answering those `lstat`s too, from its map.
 *
 * The limit holds for medians alone. The plain bench command prints means, and at a load average
 * near 12 their ratio read up to 1.04 with no defect present.
 */
import { readdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { mv } from '../../src/application/commands/mv.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import type { DirEntry, FileStat, FileSystem } from '../../src/ports/file-system.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import { removeSync } from './support/fixture-scratch.js';

const DIRECTORY_COUNT = 50;
const FILES_PER_DIRECTORY = 100;
/** Older than the index, so that no entry is racy and no moved file is hashed. */
const FILE_TIME = new Date(1_700_000_000_000);
const ITERATIONS = { warmup: 5, measured: 60 } as const;

const DIRECTORIES = Array.from({ length: DIRECTORY_COUNT }, (_, index) => `d${String(index)}`);
const FILES = Array.from({ length: FILES_PER_DIRECTORY }, (_, index) => `f${String(index)}`);

interface Direction {
  readonly from: string;
  readonly to: string;
}

const DIRECTIONS: readonly [Direction, Direction] = [
  { from: 'tree', to: 'tree2' },
  { from: 'tree2', to: 'tree' },
];

const writeDirectory = async (directory: string): Promise<void> => {
  await mkdir(directory, { recursive: true });
  for (const name of FILES) {
    const file = path.join(directory, name);
    await writeFile(file, `${file}\n`);
    await utimes(file, FILE_TIME, FILE_TIME);
  }
};

const buildRepository = async (): Promise<string> => {
  const cwd = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'tsgit-bench-mv-directory-')));
  const [{ from }] = DIRECTIONS;
  for (const directory of DIRECTORIES) await writeDirectory(path.join(cwd, from, directory));
  const repo = await openRepository({ cwd });
  await repo.init();
  await repo.add([from]);
  await repo.dispose();
  return cwd;
};

/** What the presence read would ask the disk about one source directory. */
interface Presence {
  readonly listings: ReadonlyMap<string, ReadonlyArray<DirEntry>>;
  readonly stats: ReadonlyMap<string, FileStat>;
}

/** Read once from the tree as it stands, keyed as if it stood at `source`. */
const readPresence = async (ctx: Context, source: string): Promise<Presence> => {
  const listings = new Map<string, ReadonlyArray<DirEntry>>();
  const stats = new Map<string, FileStat>();
  const [{ from: onDisk }] = DIRECTIONS;
  for (const directory of DIRECTORIES) {
    const read = `${ctx.layout.workDir}/${onDisk}/${directory}`;
    const keyed = `${ctx.layout.workDir}/${source}/${directory}`;
    listings.set(keyed, await ctx.fs.readdir(read));
    stats.set(keyed, await ctx.fs.lstat(read));
    for (const name of FILES) {
      stats.set(`${keyed}/${name}`, await ctx.fs.lstat(`${read}/${name}`));
    }
  }
  return { listings, stats };
};

const answerFrom = <T>(answers: ReadonlyMap<string, T>, file: string): T => {
  const answer = answers.get(file);
  if (answer === undefined) throw new Error(`no presence recorded for ${file}`);
  return answer;
};

/** `readdir` and `lstat` strictly beneath `source` answer from memory; the rest goes to disk. */
const answeringPresence = (ctx: Context, source: string, presence: Presence): Context => {
  const beneath = `${ctx.layout.workDir}/${source}/`;
  const overrides: Pick<FileSystem, 'readdir' | 'lstat'> = {
    readdir: async (file) =>
      file.startsWith(beneath) ? answerFrom(presence.listings, file) : ctx.fs.readdir(file),
    lstat: async (file) =>
      file.startsWith(beneath) ? answerFrom(presence.stats, file) : ctx.fs.lstat(file),
  };
  const fs: FileSystem = Object.assign(Object.create(ctx.fs), overrides);
  return { ...ctx, fs };
};

type Move = (direction: Direction) => Promise<unknown>;

const moveAlone = async (cwd: string): Promise<Move> => {
  const ctx = createNodeContext({ workDir: cwd });
  const sut = mv;
  return ({ from, to }) => sut(ctx, [from], to);
};

const listDirectories = (cwd: string, source: string): void => {
  for (const directory of DIRECTORIES) {
    readdirSync(path.join(cwd, source, directory), { withFileTypes: true });
  }
};

const moveBesideItsListings = async (cwd: string): Promise<Move> => {
  const ctx = createNodeContext({ workDir: cwd });
  const contexts = new Map<string, Context>();
  for (const { from } of DIRECTIONS) {
    contexts.set(from, answeringPresence(ctx, from, await readPresence(ctx, from)));
  }
  const sut = mv;
  return async ({ from, to }) => {
    listDirectories(cwd, from);
    await sut(answerFrom(contexts, from), [from], to);
  };
};

const directoryMoveScenario = (whenThen: string, prepare: (cwd: string) => Promise<Move>): void => {
  benchScenario(
    'Given 5000 tracked files in 50 directories below one directory',
    whenThen,
    () => {
      const fixture = prepared(async () => {
        const cwd = await buildRepository();
        return { cwd, move: await prepare(cwd) };
      });
      const tally = { calls: 0 };
      let lastCall: Promise<unknown> = Promise.resolve();
      return {
        setup: fixture.setup,
        // A move still in flight would recreate files under the directory being removed.
        teardown: fixture.release(async ({ cwd }) => {
          await lastCall;
          removeSync(cwd);
        }),
        sut: async (): Promise<void> => {
          const direction = DIRECTIONS[tally.calls % 2 === 0 ? 0 : 1];
          tally.calls += 1;
          lastCall = fixture.get().move(direction);
          await lastCall;
        },
      };
    },
    { fixedIterations: ITERATIONS },
  );
};

directoryMoveScenario('When mv renames that directory, Then measure tsgit alone', moveAlone);
directoryMoveScenario(
  'When mv renames it with presence answered from memory beside one listing per directory, Then measure tsgit alone',
  moveBesideItsListings,
);
