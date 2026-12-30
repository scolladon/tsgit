import type { FilePath, RefName } from '../../../domain/objects/object-id.js';
import { validateRefName } from '../../../domain/refs/index.js';
import type { Context } from '../../../ports/context.js';
import { findLastEntry } from '../../primitives/config-read.js';
import { writeEscapedText } from '../../primitives/internal/escaped-text-file.js';
import { refStorageOf } from '../../primitives/internal/gitlink-ref-storage.js';
import { invalidateHeadSlot } from '../../primitives/internal/head-file.js';
import { type ConfigOperation, updateConfigOperations } from '../../primitives/update-config.js';
import { gitDirUndo } from './git-dir-undo.js';

interface BootstrapOptions {
  readonly initialBranch: string;
  readonly bare: boolean;
  readonly objectFormat?: 'sha1' | 'sha256';
}

interface BootstrapResult {
  readonly gitDir: FilePath;
  readonly initialBranch: RefName;
  readonly bare: boolean;
}

const INFO_EXCLUDE = `# git ls-files --others --exclude-from=.git/info/exclude
# Lines that start with '#' are comments.
# For a project mostly in C, the following would be a good set of
# exclude patterns (uncomment them if you want to use them):
# *.[oa]
# *~
`;

const DESCRIPTION = "Unnamed repository; edit this file 'description' to name the repository.\n";

const EXTENSIONS_BLOCK = '[extensions]\n\tobjectformat = sha256\n';

// Only the format bump is format-conditional. git's own init also writes
// `logallrefupdates`, `ignorecase` and `precomposeunicode`, but NONE of them
// is a property of the object format — measured across all four init
// variants on git 2.55.0: sha1 and sha256 emit the same set,
// `logallrefupdates` is gated on NOT being bare, and the other two are
// filesystem probes (true on a case-insensitive, decomposing volume; absent
// elsewhere). Emitting them on the sha256 branch alone would write a config
// git never writes — `logallrefupdates = true` beside `bare = true`, and an
// `ignorecase = true` that is a claim about the filesystem rather than a
// default. Adding them correctly is a separate, format-independent concern.
const coreBlock = (bare: boolean, objectFormat?: 'sha1' | 'sha256'): string => {
  const version = objectFormat === 'sha256' ? 1 : 0;
  return `[core]\n\trepositoryformatversion = ${version}\n\tfilemode = true\n\tbare = ${bare ? 'true' : 'false'}\n`;
};

/**
 * `[extensions]` precedes `[core]` — measured against `git init
 * --object-format=sha256` byte-for-byte; a writer that swaps the order is
 * semantically identical but byte-different, so the order is load-bearing.
 */
const renderConfig = (bare: boolean, objectFormat?: 'sha1' | 'sha256'): string =>
  objectFormat === 'sha256'
    ? `${EXTENSIONS_BLOCK}${coreBlock(bare, objectFormat)}`
    : coreBlock(bare, objectFormat);

const setCore = (key: string, value: string): ConfigOperation => ({
  kind: 'set',
  section: 'core',
  key,
  value,
});

const SHA256_EXTENSION: ConfigOperation = {
  kind: 'set',
  section: 'extensions',
  key: 'objectformat',
  value: 'sha256',
};

/**
 * git writes the format keys over a config that is there, and leaves the others in it. It reads
 * the recorded format first, and refuses one it does not know.
 */
const configureStanding = async (ctx: Context, opts: BootstrapOptions): Promise<void> => {
  await refStorageOf(ctx.fs, ctx.layout.gitDir);
  const recorded = await findLastEntry(ctx, 'extensions', 'objectformat');
  const asked = opts.objectFormat === 'sha256';
  await updateConfigOperations(ctx, [
    ...(asked ? [SHA256_EXTENSION] : []),
    setCore('repositoryformatversion', asked || recorded?.value === 'sha256' ? '1' : '0'),
    setCore('filemode', 'true'),
    setCore('bare', String(opts.bare)),
  ]);
};

const writeConfig = async (ctx: Context, opts: BootstrapOptions): Promise<void> => {
  const file = `${ctx.layout.gitDir}/config`;
  if (await ctx.fs.exists(file)) return configureStanding(ctx, opts);
  await ctx.fs.writeUtf8(file, renderConfig(opts.bare, opts.objectFormat));
};

/** git copies a template only where no file of its name stands. */
const writeTemplate = async (ctx: Context, name: string, text: string): Promise<void> => {
  const file = `${ctx.layout.gitDir}/${name}`;
  if (!(await ctx.fs.exists(file))) await ctx.fs.writeUtf8(file, text);
};

/**
 * Create a fresh `.git` layout at `ctx.layout.gitDir`. Used by `init` and `clone`.
 *
 * On any I/O failure mid-bootstrap, what was made is taken back, so callers get either a
 * complete repository or none. In a git directory that already held something, nothing is
 * taken back, and the config, the description and the exclude file that stand there are kept.
 *
 * `initialBranch` is validated via `validateRefName` BEFORE any filesystem
 * mutation; an invalid value throws `INVALID_REF` cleanly without polluting
 * the working directory.
 */
export const bootstrapRepository = async (
  ctx: Context,
  opts: BootstrapOptions,
): Promise<BootstrapResult> => {
  const branch = validateRefName(opts.initialBranch);
  const gitDir = ctx.layout.gitDir;
  const undo = await gitDirUndo(ctx);
  try {
    await ctx.fs.mkdir(gitDir);
    // The config first: one that stands and is refused is so before anything is made.
    await writeConfig(ctx, opts);
    // Deliberately a raw write, not `getRefStore(ctx).applyRefUpdates`: no
    // repository exists yet for a `RefStore` to route through, and this is
    // exactly what keeps `init` emitting `repositoryformatversion = 0` with
    // no `[extensions]` — tsgit must never create a reftable repository by
    // accident and trip its own backend.
    await writeEscapedText(ctx, `${gitDir}/HEAD`, `ref: refs/heads/${branch}\n`);
    invalidateHeadSlot(ctx);
    await ctx.fs.mkdir(`${gitDir}/refs/heads`);
    await ctx.fs.mkdir(`${gitDir}/refs/tags`);
    await ctx.fs.mkdir(`${gitDir}/objects/info`);
    await ctx.fs.mkdir(`${gitDir}/objects/pack`);
    await writeTemplate(ctx, 'info/exclude', INFO_EXCLUDE);
    await writeTemplate(ctx, 'description', DESCRIPTION);
  } catch (err) {
    // Best-effort cleanup; its own failure is dropped so the original error surfaces.
    await undo().catch(() => undefined);
    throw err;
  }
  return {
    gitDir: gitDir as FilePath,
    initialBranch: branch,
    bare: opts.bare,
  };
};
