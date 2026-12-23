import { resolveAttribute } from '../../domain/attributes/index.js';
import { primaryPath } from '../../domain/diff/change-path.js';
import type { DiffChange, PatchFile } from '../../domain/diff/index.js';
import { isGitlink } from '../../domain/diff/index.js';
import { isBinary } from '../../domain/diff/line-diff.js';
import { MAX_SCORE } from '../../domain/diff/similarity.js';
import { isRegularFileMode } from '../../domain/objects/file-mode.js';
import type { FileMode, FilePath, ObjectId } from '../../domain/objects/index.js';
import type { CommandRunner } from '../../ports/command-runner.js';
import type { Context } from '../../ports/context.js';
import { applyTextconv } from './apply-textconv.js';
import { readConfig } from './config-read.js';
import { boundedMapFor } from './internal/concurrency.js';
import { type AttributeProvider, buildAttributeProvider } from './internal/read-gitattributes.js';
import { resolveDriverBinary } from './internal/resolve-similarity-content-kind.js';
import { readBlob } from './read-blob.js';
import { type BinaryOverridePair, resolveBinaryOverride } from './resolve-binary-override.js';

const SUBPROJECT_PREFIX = 'Subproject commit ';

const encoder = new TextEncoder();

/** Options for `materialisePatchFiles` and `materialiseOne`. */
export interface MaterialisePatchFilesOptions {
  /**
   * When `true`, resolve the `diff` attribute for each path to apply binary
   * overrides and, when `ctx.command` is also present, execute any configured
   * `diff=<name>` textconv driver before returning content.
   *
   * Defaults to `false` — raw blob bytes are returned, no attribute lookup.
   *
   * Enable only for the display path (`diff-trees` → `git diff` / `git log -p`).
   * Consumers that need content-stable bytes (patch-id, rebase patch file,
   * range-diff inner diffs) must leave this unset.
   */
  readonly applyTextconv?: boolean;
  /**
   * Set to `false` to resolve the `diff` attribute overrides without running
   * any textconv driver — the stat pass, since git's builtin_diffstat counts
   * raw blobs and never calls fill_textconv. Ignored unless `applyTextconv`
   * is `true`.
   */
  readonly runTextconv?: boolean;
  /**
   * Reuse an already-built attribute provider instead of building a fresh
   * one — callers that resolve attributes themselves (the whitespace drop
   * pass) thread theirs through so a K-change pass builds one provider, not
   * K+1. Ignored unless `applyTextconv` is `true`.
   */
  readonly getProvider?: () => Promise<AttributeProvider>;
}

function synthesizeGitlink(oid: ObjectId): Uint8Array {
  return encoder.encode(`${SUBPROJECT_PREFIX}${oid}\n`);
}

async function resolveSide(ctx: Context, mode: FileMode, id: ObjectId): Promise<Uint8Array> {
  if (isGitlink(mode)) return synthesizeGitlink(id);
  const blob = await readBlob(ctx, id);
  return blob.content;
}

/** Bundled override/textconv config — only present when applyTextconv is enabled.
 *  `runner` is defined only when `ctx.command` is available (textconv execution).
 *  `getProvider` is always available when the config object exists. */
interface OverrideConfig {
  readonly runner: CommandRunner | undefined;
  readonly getProvider: () => Promise<AttributeProvider>;
}

/**
 * Resolve the textconv command string (if any) for a named diff driver.
 * Returns `undefined` when the driver section is absent or has no textconv key.
 */
async function resolveTextconvCommand(
  ctx: Context,
  driverName: string,
): Promise<string | undefined> {
  // An empty value stays configured: git keeps it and then fails to run it.
  return (await readConfig(ctx)).diff?.get(driverName)?.textconv;
}

/**
 * Resolve override pair + textconv command for a path using a SINGLE
 * `sourcesForPath` call. `driverBinary` (`diff.<name>.binary`) is read via
 * `resolveDriverBinary` — the SAME reader `resolveSimilarityOverride`'s
 * caller uses for rename/break scoring, never duplicated here — so numstat,
 * patch and rename scoring all honour one tristate identically. The
 * `rawIsBinary` check uses the raw bytes BEFORE any textconv transform, and
 * is only ever evaluated when BOTH a textconv is configured AND
 * `driverBinary` itself leaves the answer unset (see `resolveBinaryOverride`
 * for why that ONE combination needs it — every other combination resolves
 * without reading blob content at all).
 *
 * Returns both the `BinaryOverridePair` and the optional textconv command string
 * (only if a configured external driver applies).
 */
async function resolveOverrideAndCommand(
  ctx: Context,
  provider: AttributeProvider,
  filePath: string,
  rawIsBinary: () => boolean | Promise<boolean>,
): Promise<{ pair: BinaryOverridePair; command: string | undefined }> {
  const { sources, macros } = await provider.sourcesForPath(
    filePath as Parameters<typeof provider.sourcesForPath>[0],
  );
  const diffAttr = resolveAttribute(
    sources,
    filePath as Parameters<typeof resolveAttribute>[1],
    'diff',
    macros,
  );

  const [command, driverBinary] = await Promise.all([
    typeof diffAttr === 'object' ? resolveTextconvCommand(ctx, diffAttr.set) : undefined,
    resolveDriverBinary(ctx, diffAttr),
  ]);
  const textconvConfigured = command !== undefined;

  // The raw-content scan is only ever consumed by resolveBinaryOverride's own
  // driverBinary-unset + textconv-configured branch — every other state
  // (explicit driverBinary, or no textconv at all) resolves without it.
  const needsRawSniff = textconvConfigured && driverBinary === undefined;
  const pair = resolveBinaryOverride(diffAttr, {
    textconvConfigured,
    driverBinary,
    // Stryker disable next-line BooleanLiteral: equivalent — this fallback runs only when needsRawSniff is false, but resolveBinaryOverride reads rawIsBinary only when that same condition holds, so the fallback value is never consumed
    rawIsBinary: needsRawSniff ? await rawIsBinary() : false,
  });
  return { pair, command };
}

/** The path a side of `change` holds: git names the driver's input after it. */
const sidePath = (change: DiffChange, side: 'old' | 'new'): FilePath => {
  if (side === 'old') return 'oldPath' in change ? change.oldPath : primaryPath(change);
  return 'newPath' in change ? change.newPath : primaryPath(change);
};

/** Apply textconv when a runner and command are available and the mode is not a gitlink. */
async function maybeTextconv(
  ctx: Context,
  runner: CommandRunner,
  command: string,
  change: DiffChange,
  side: 'old' | 'new',
  mode: FileMode,
  raw: Uint8Array,
): Promise<Uint8Array> {
  if (isGitlink(mode)) return raw;
  return applyTextconv(ctx, runner, command, raw, sidePath(change, side));
}

const BOTH_BINARY: BinaryOverridePair = { patch: 'binary', numstat: 'binary' };

const hasTwoRegularSides = (change: DiffChange): boolean =>
  'oldMode' in change &&
  'newMode' in change &&
  isRegularFileMode(change.oldMode) &&
  isRegularFileMode(change.newMode);

/** git asks the `default` driver about a side that is missing or no regular file. One binary side
 *  makes the pair binary, whatever the path's own attribute says of the other. */
const defaultDriverSaysBinary = async (ctx: Context, change: DiffChange): Promise<boolean> =>
  !hasTwoRegularSides(change) && (await resolveDriverBinary(ctx, 'unspecified')) === true;

/** Spread `BinaryOverridePair` fields into a `PatchFile` conditionally. */
function withOverride(base: PatchFile, pair: BinaryOverridePair): PatchFile {
  return {
    ...base,
    ...(pair.patch !== undefined ? { patchBinaryOverride: pair.patch } : {}),
    ...(pair.numstat !== undefined ? { numstatBinaryOverride: pair.numstat } : {}),
  };
}

/** Apply textconv to both sides when runner + command are present. */
async function applyTextconvBothSides(
  ctx: Context,
  config: OverrideConfig,
  command: string | undefined,
  change: DiffChange,
  oldRaw: Uint8Array,
  newRaw: Uint8Array,
  oldMode: FileMode,
  newMode: FileMode,
): Promise<[Uint8Array, Uint8Array]> {
  if (config.runner === undefined || command === undefined) return [oldRaw, newRaw];
  return Promise.all([
    maybeTextconv(ctx, config.runner, command, change, 'old', oldMode, oldRaw),
    maybeTextconv(ctx, config.runner, command, change, 'new', newMode, newRaw),
  ]);
}

async function materialiseAdd(
  ctx: Context,
  change: DiffChange & { type: 'add' },
  config: OverrideConfig | undefined,
): Promise<PatchFile> {
  if (isGitlink(change.newMode)) return { change, newContent: synthesizeGitlink(change.newId) };
  const blob = await readBlob(ctx, change.newId);
  const rawNew = blob.content;
  if (config === undefined) return { change, newContent: rawNew };
  const provider = await config.getProvider();
  const { pair, command } = await resolveOverrideAndCommand(
    ctx,
    provider,
    primaryPath(change),
    () => isBinary(rawNew),
  );
  const newContent =
    config.runner !== undefined && command !== undefined
      ? await maybeTextconv(ctx, config.runner, command, change, 'new', change.newMode, rawNew)
      : rawNew;
  return withOverride({ change, newContent, numstatNewContent: rawNew }, pair);
}

async function materialiseDelete(
  ctx: Context,
  change: DiffChange & { type: 'delete' },
  config: OverrideConfig | undefined,
): Promise<PatchFile> {
  if (isGitlink(change.oldMode)) return { change, oldContent: synthesizeGitlink(change.oldId) };
  const blob = await readBlob(ctx, change.oldId);
  const rawOld = blob.content;
  if (config === undefined) return { change, oldContent: rawOld };
  const provider = await config.getProvider();
  const { pair, command } = await resolveOverrideAndCommand(
    ctx,
    provider,
    primaryPath(change),
    () => isBinary(rawOld),
  );
  const oldContent =
    config.runner !== undefined && command !== undefined
      ? await maybeTextconv(ctx, config.runner, command, change, 'old', change.oldMode, rawOld)
      : rawOld;
  return withOverride({ change, oldContent, numstatOldContent: rawOld }, pair);
}

async function materialiseRenameOrCopy(
  ctx: Context,
  change: DiffChange & { type: 'rename' | 'copy' },
  config: OverrideConfig | undefined,
): Promise<PatchFile> {
  if (change.similarity.score === MAX_SCORE) {
    // Pure rename/copy (no content diff) — no content to carry; still resolve override
    // for the numstat surface so binary attribute is honoured even when blobs are identical.
    if (config === undefined) return { change };
    const provider = await config.getProvider();
    // Gitlink sides have no blob in the object store — synthesize is pointer-only; treat as non-binary.
    const { pair } = await resolveOverrideAndCommand(
      ctx,
      provider,
      primaryPath(change),
      async () =>
        isGitlink(change.newMode) ? false : isBinary((await readBlob(ctx, change.newId)).content),
    );
    return withOverride({ change }, pair);
  }
  const [oldBlob, newBlob] = await Promise.all([
    readBlob(ctx, change.oldId),
    readBlob(ctx, change.newId),
  ]);
  if (config === undefined) {
    return { change, oldContent: oldBlob.content, newContent: newBlob.content };
  }
  const provider = await config.getProvider();
  const { pair, command } = await resolveOverrideAndCommand(
    ctx,
    provider,
    primaryPath(change),
    () => isBinary(oldBlob.content) || isBinary(newBlob.content),
  );
  const [oldContent, newContent] = await applyTextconvBothSides(
    ctx,
    config,
    command,
    change,
    oldBlob.content,
    newBlob.content,
    change.oldMode,
    change.newMode,
  );
  return withOverride(
    {
      change,
      oldContent,
      newContent,
      numstatOldContent: oldBlob.content,
      numstatNewContent: newBlob.content,
    },
    pair,
  );
}

async function materialiseModifySameId(
  ctx: Context,
  change: DiffChange & { type: 'modify' | 'type-change' },
  config: OverrideConfig | undefined,
): Promise<PatchFile> {
  const blob = await readBlob(ctx, change.oldId);
  const rawBytes = blob.content;
  if (config === undefined) return { change, oldContent: rawBytes, newContent: rawBytes };
  const provider = await config.getProvider();
  const { pair, command } = await resolveOverrideAndCommand(
    ctx,
    provider,
    primaryPath(change),
    () => isBinary(rawBytes),
  );
  const [oldContent, newContent] = await applyTextconvBothSides(
    ctx,
    config,
    command,
    change,
    rawBytes,
    rawBytes,
    change.oldMode,
    change.newMode,
  );
  return withOverride(
    { change, oldContent, newContent, numstatOldContent: rawBytes, numstatNewContent: rawBytes },
    pair,
  );
}

async function materialiseModifyDifferentIds(
  ctx: Context,
  change: DiffChange & { type: 'modify' | 'type-change' },
  config: OverrideConfig | undefined,
): Promise<PatchFile> {
  const [oldRaw, newRaw] = await Promise.all([
    resolveSide(ctx, change.oldMode, change.oldId),
    resolveSide(ctx, change.newMode, change.newId),
  ]);
  if (config === undefined) return { change, oldContent: oldRaw, newContent: newRaw };
  // Use raw blob bytes for rawIsBinary — gitlink-synthesized content should not
  // pollute the binary detection so treat gitlink sides as non-binary.
  const oldForBinary = isGitlink(change.oldMode) ? new Uint8Array(0) : oldRaw;
  const newForBinary = isGitlink(change.newMode) ? new Uint8Array(0) : newRaw;
  const provider = await config.getProvider();
  const { pair, command } = await resolveOverrideAndCommand(
    ctx,
    provider,
    primaryPath(change),
    () => isBinary(oldForBinary) || isBinary(newForBinary),
  );
  const [oldContent, newContent] = await applyTextconvBothSides(
    ctx,
    config,
    command,
    change,
    oldRaw,
    newRaw,
    change.oldMode,
    change.newMode,
  );
  return withOverride(
    { change, oldContent, newContent, numstatOldContent: oldRaw, numstatNewContent: newRaw },
    pair,
  );
}

/**
 * Hydrate list of `DiffChange` entries into the blob bytes the unified-diff
 * serializer needs. `add` / `delete` / `rename` shapes load only the relevant
 * side (or neither for a pure rename); `modify` / `type-change` load both
 * sides, short-circuiting when both ids match (mode-only modify).
 *
 * Textconv is opt-in: pass `{ applyTextconv: true }` to enable driver
 * transforms on non-gitlink sides for the display path. When opted in,
 * `diff` attribute overrides are also resolved and attached to `PatchFile`.
 * Consumers that need content-stable raw bytes (patch-id, rebase patch,
 * range-diff) must omit the option. Gitlink sides always use the synthesized
 * `Subproject commit` line. OIDs on the `DiffChange` are never touched.
 */
export async function materialisePatchFiles(
  ctx: Context,
  changes: ReadonlyArray<DiffChange>,
  options?: MaterialisePatchFilesOptions,
): Promise<ReadonlyArray<PatchFile>> {
  let providerPromise: Promise<AttributeProvider> | undefined;
  const config: OverrideConfig | undefined =
    options?.applyTextconv === true
      ? {
          runner: options.runTextconv === false ? undefined : ctx.command,
          getProvider:
            options.getProvider ?? (() => (providerPromise ??= buildAttributeProvider(ctx))),
        }
      : undefined;

  return boundedMapFor(ctx, 'ioBound', changes, (c) => materialiseOne(ctx, c, config));
}

export async function materialiseOne(
  ctx: Context,
  change: DiffChange,
  config?: OverrideConfig | undefined,
): Promise<PatchFile> {
  // `config` is the sole gate: callers that want textconv/override must supply it.
  // materialiseOne never auto-infers from ctx.command so the caller
  // controls the opt-in (materialisePatchFiles gates it via options.applyTextconv).
  if (config !== undefined && (await defaultDriverSaysBinary(ctx, change))) {
    return withOverride(await hydrate(ctx, change, undefined), BOTH_BINARY);
  }
  return hydrate(ctx, change, config);
}

async function hydrate(
  ctx: Context,
  change: DiffChange,
  config: OverrideConfig | undefined,
): Promise<PatchFile> {
  if (change.type === 'add') return materialiseAdd(ctx, change, config);
  if (change.type === 'delete') return materialiseDelete(ctx, change, config);
  if (change.type === 'rename' || change.type === 'copy') {
    return materialiseRenameOrCopy(ctx, change, config);
  }
  // modify / type-change — resolve sides independently.
  // Short-circuit when ids match (mode-only modify), but only when neither side is
  // gitlink: gitlink pointer-bump always differs in oids, but guard explicitly to
  // keep the existing mode-only short-circuit test green.
  if (change.oldId === change.newId && !isGitlink(change.oldMode) && !isGitlink(change.newMode)) {
    return materialiseModifySameId(ctx, change, config);
  }
  return materialiseModifyDifferentIds(ctx, change, config);
}
