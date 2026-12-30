import type { IndexEntry } from '../../../domain/git-index/index.js';
import type { FilePath } from '../../../domain/objects/index.js';
import { submoduleNameNotFound } from '../../../domain/submodule/error.js';
import type { SubmoduleUpdateMode } from '../../../domain/submodule/update-mode.js';
import type { Context } from '../../../ports/context.js';
import { warnPastConfigFault } from '../../primitives/internal/config-fault.js';
import { assertRepoSettingsValid } from '../../primitives/internal/repo-settings-gate.js';
import type { GitmodulesRow } from '../../primitives/parse-gitmodules.js';
import { readIndex } from '../../primitives/read-index.js';
import { type ConfigBatch, inConfigBatch } from './config-batch.js';
import { assertOperationalRepository, requireWorkTree } from './repo-state.js';
import { hasActivePathspecs, isSubmoduleActive, lastSubmoduleValue } from './submodule-active.js';
import { readSettledRows } from './submodule-rows.js';
import { type PathedRow, rowAt, selectGitlinks } from './submodule-selection.js';
import { setSubmoduleOp } from './submodule-setting.js';
import {
  createSubmoduleUrlResolver,
  resolveRowUrl,
  type SubmoduleUrlResolver,
} from './submodule-url.js';

export interface SubmoduleInitOptions {
  /** Gitlink paths to register. Default: every gitlink of the index, narrowed by `submodule.active`. */
  readonly paths?: ReadonlyArray<string>;
}

export interface SubmoduleInitEntry {
  readonly name: string;
  readonly path: FilePath;
  /** Resolved URL now in `.git/config` (newly written, or the preserved existing value). */
  readonly url: string;
  /** True when this call wrote the registration; false when it was already registered. */
  readonly registered: boolean;
  readonly update?: SubmoduleUpdateMode;
}

export interface SubmoduleInitResult {
  readonly entries: ReadonlyArray<SubmoduleInitEntry>;
}

/**
 * Register submodules into `.git/config` (`git submodule init`). Walks the
 * gitlinks of the index, each written before the next is read: an inactive one
 * gets `active = true`, then the resolved `url` and the validated `update` mode
 * are written where the config has none. A registered url is kept
 * (`registered: false`). Without `paths`, a set `submodule.active` narrows the
 * walk to the active submodules. Relative `.gitmodules` URLs resolve against
 * the superproject's default-remote URL.
 */
export const submoduleInit = (
  ctx: Context,
  opts: SubmoduleInitOptions = {},
): Promise<SubmoduleInitResult> => initSubmodules(ctx, opts);

/** git's `module_list_active`: each gitlink is judged before the first is registered. */
const activeGitlinks = async (
  ctx: Context,
  rows: ReadonlyArray<GitmodulesRow>,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<IndexEntry>> => {
  const active: IndexEntry[] = [];
  for (const gitlink of gitlinks) {
    const row = rowAt(rows, gitlink.path);
    if (row !== undefined && (await isSubmoduleActive(ctx, row.name, gitlink.path))) {
      active.push(gitlink);
    }
  }
  return active;
};

/** What every path of one `init` run reads. */
interface InitRun {
  readonly ctx: Context;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly updateModes: ReadonlyMap<string, SubmoduleUpdateMode>;
  readonly resolveUrl: SubmoduleUrlResolver;
  readonly batch: ConfigBatch;
}

/** One path's entry, and whether its url or update mode waits to be written: git dies without those. */
interface Registration {
  readonly entry: SubmoduleInitEntry;
  readonly mustWrite: boolean;
}

/** The url, then the update mode, each written only where the config has none. */
const writeRegistration = async (
  { ctx, updateModes, batch, ...run }: InitRun,
  row: PathedRow,
  path: FilePath,
): Promise<Registration> => {
  const { name } = row;
  const known = await lastSubmoduleValue(ctx, name, 'url');
  const url = known ?? (await resolveRowUrl(run, row));
  const registered = known === undefined;
  if (registered) batch.add(setSubmoduleOp(name, 'url', url));
  const knownUpdate = await lastSubmoduleValue(ctx, name, 'update');
  const update = updateModes.get(name);
  const addsUpdate = update !== undefined && knownUpdate === undefined;
  if (addsUpdate) batch.add(setSubmoduleOp(name, 'update', update));
  const entry = { name, path, url, registered, ...(update === undefined ? {} : { update }) };
  return { entry, mustWrite: registered || addsUpdate };
};

const registerSubmodule = async (run: InitRun, path: FilePath): Promise<Registration> => {
  const row = rowAt(run.rows, path);
  if (row === undefined) throw submoduleNameNotFound(path);
  if (!(await isSubmoduleActive(run.ctx, row.name, path))) {
    run.batch.add({ ...setSubmoduleOp(row.name, 'active', 'true'), whenDoubled: 'keep' });
  }
  return writeRegistration(run, row, path);
};

/** Each gitlink's registration in turn: what one sets stands when the next refuses. */
const registerEach = async (
  run: InitRun,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<Registration>> => {
  const registrations: Registration[] = [];
  for (const { path } of gitlinks) registrations.push(await registerSubmodule(run, path));
  return registrations;
};

/** git goes on when the only thing it cannot write is `active`. */
const registerAll = async (
  run: InitRun,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<SubmoduleInitEntry>> => {
  const registrations = await registerEach(run, gitlinks);
  if (!registrations.some(({ mustWrite }) => mustWrite)) {
    await warnPastConfigFault(
      run.ctx,
      'submodule left not marked active in the config',
      run.batch.flush,
    );
  }
  return registrations.map(({ entry }) => entry);
};

/** {@link submoduleInit}, resolving relative urls through `shared` when the caller
 *  resolves urls of its own within one command. */
export const initSubmodules = async (
  ctx: Context,
  opts: SubmoduleInitOptions,
  shared?: SubmoduleUrlResolver,
): Promise<SubmoduleInitResult> => {
  await assertOperationalRepository(ctx);
  await assertRepoSettingsValid(ctx);
  const workDir = requireWorkTree(ctx, 'submodule init');
  const index = await readIndex(ctx);
  const gitlinks = selectGitlinks(index, opts.paths);
  const settled = await readSettledRows(ctx, { workDir, entries: index.entries }, gitlinks);
  const resolveUrl = shared ?? createSubmoduleUrlResolver(ctx, workDir);
  const narrows = opts.paths === undefined && (await hasActivePathspecs(ctx));
  const selected = narrows ? await activeGitlinks(ctx, settled.rows, gitlinks) : gitlinks;
  const entries = await inConfigBatch(ctx, (batch) =>
    registerAll({ ctx, ...settled, resolveUrl, batch }, selected),
  );
  return { entries };
};
