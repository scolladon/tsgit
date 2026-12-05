/**
 * Shared fixture builders for tier-1 command tests (Step 5 onward). Test-only
 * helpers — never shipped.
 *
 * These wrap's lower-level `buildSeededContext` (in primitives/fixtures)
 * with an ergonomic `RepoSeed` shape that maps closer to "what a real repo
 * looks like" than to the internal object/ref/index shapes.
 */

import { vi } from 'vitest';
import { getObjectStore } from '../../../../src/application/primitives/object-store.js';
import type { HookName } from '../../../../src/domain/hooks/index.js';
import { serializeObject } from '../../../../src/domain/objects/git-object.js';
import type {
  AuthorIdentity,
  CommitData,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { ObjectId as ObjectIdFactory } from '../../../../src/domain/objects/index.js';
import { encodePktStream } from '../../../../src/domain/protocol/pkt-line.js';
import { computeLooseObjectPath } from '../../../../src/domain/storage/loose-path.js';
import type { Context } from '../../../../src/ports/context.js';
import type { HookRunner } from '../../../../src/ports/hook-runner.js';
import type {
  HttpRequest,
  HttpResponse,
  HttpTransport,
} from '../../../../src/ports/http-transport.js';
import type { ProgressReporter } from '../../../../src/ports/progress-reporter.js';

const DEFAULT_AUTHOR: AuthorIdentity = {
  name: 'Test',
  email: 'test@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

export interface RepoSeedCommit {
  readonly tree: string;
  readonly parents?: ReadonlyArray<string>;
  readonly message?: string;
  readonly author?: AuthorIdentity;
}

export interface RepoSeed {
  readonly commits?: ReadonlyArray<RepoSeedCommit>;
  /** ref name → oid (as 40-char hex). The seeded commit oids are returned via `seedRepo`. */
  readonly refs?: Readonly<Record<string, string>>;
  /** Initial HEAD: ref name (`refs/heads/main`) or oid. Defaults to refs/heads/main. */
  readonly head?: string;
  /** Working-tree files. Each path is repo-relative; content is UTF-8 written. */
  readonly workingTree?: Readonly<Record<string, string>>;
}

export interface RepoSeedResult {
  /** Object ids of the seeded commits, in input order. */
  readonly commitIds: ReadonlyArray<ObjectId>;
}

/**
 * Seed `ctx` with the requested commits, refs, working-tree files, and HEAD.
 * Commit ids are computed by re-hashing — the input `tree`/`parents` strings
 * are taken verbatim, so callers needing real-graph traversal should pass
 * 40-hex strings consistently.
 */
export const seedRepo = async (ctx: Context, seed: RepoSeed): Promise<RepoSeedResult> => {
  const commitIds: ObjectId[] = [];
  for (const c of seed.commits ?? []) {
    const commitData: CommitData = {
      tree: ObjectIdFactory.from(c.tree),
      parents: (c.parents ?? []).map((p) => ObjectIdFactory.from(p)),
      author: c.author ?? DEFAULT_AUTHOR,
      committer: c.author ?? DEFAULT_AUTHOR,
      message: c.message ?? 'commit',
      extraHeaders: [],
    };
    const id = await writeLooseCommit(ctx, commitData);
    commitIds.push(id);
  }
  for (const [name, idHex] of Object.entries(seed.refs ?? {})) {
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${name}`, `${idHex}\n`);
  }
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/HEAD`,
    seed.head !== undefined && /^[0-9a-f]{40}$/.test(seed.head)
      ? `${seed.head}\n`
      : `ref: ${seed.head ?? 'refs/heads/main'}\n`,
  );
  for (const [path, content] of Object.entries(seed.workingTree ?? {})) {
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);
  }
  return { commitIds };
};

const writeLooseCommit = async (ctx: Context, data: CommitData): Promise<ObjectId> => {
  // The id field on Commit is computed; serializeObject ignores it (works on data only).
  const placeholderId = ObjectIdFactory.from('0'.repeat(40));
  const obj = { type: 'commit' as const, id: placeholderId, data };
  const bytes = serializeObject(obj, ctx.hashConfig);
  const id = (await ctx.hash.hashHex(bytes)) as ObjectId;
  const compressed = await ctx.compressor.deflate(bytes);
  await ctx.fs.write(`${ctx.layout.gitDir}/objects/${computeLooseObjectPath(id)}`, compressed);
  return id;
};

export interface RemoteAdvertisement {
  readonly refs: ReadonlyArray<{ readonly name: RefName; readonly id: ObjectId }>;
  readonly head?: RefName;
  readonly capabilities?: ReadonlyArray<string>;
}

/**
 * Build a synthetic upload-pack transport: the `info/refs` GET returns the
 * pkt-line-framed advertisement; the `git-upload-pack` POST returns a NAK
 * pkt followed by `\x01<packBody>` framed as sideband-1.
 */
export const memoryRemote = (
  advertisement: RemoteAdvertisement,
  packBody: Uint8Array,
): HttpTransport => {
  const ENCODER = new TextEncoder();
  const adsBytes = buildAdvertisement(advertisement, ENCODER);
  const packResponse = buildPackResponse(packBody, ENCODER);
  return {
    request: async (req: HttpRequest): Promise<HttpResponse> => {
      const body = req.url.includes('info/refs') ? adsBytes : packResponse;
      return {
        statusCode: 200,
        headers: {},
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
      };
    },
  };
};

const buildAdvertisement = (ad: RemoteAdvertisement, encoder: TextEncoder): Uint8Array => {
  const caps = (ad.capabilities ?? []).join(' ');
  const lines: Uint8Array[] = [];
  lines.push(encoder.encode('# service=git-upload-pack\n'));
  ad.refs.forEach((r, idx) => {
    if (idx === 0) {
      lines.push(encoder.encode(`${r.id} ${r.name}\0${caps}\n`));
    } else {
      lines.push(encoder.encode(`${r.id} ${r.name}\n`));
    }
  });
  return encodePktStream(lines);
};

const buildPackResponse = (packBody: Uint8Array, encoder: TextEncoder): Uint8Array => {
  const nak = encoder.encode('NAK\n');
  const sidebandPack = new Uint8Array(packBody.length + 1);
  sidebandPack[0] = 0x01;
  sidebandPack.set(packBody, 1);
  return encodePktStream([nak, sidebandPack]);
};

export interface RecordedTransport {
  readonly transport: HttpTransport;
  /** Snapshots of every request issued via this transport, in arrival order. */
  readonly requests: ReadonlyArray<HttpRequest>;
}

/**
 * Wrap a transport (or default to a 200-empty stub) and capture every request
 * for assertion. Use when a test cares about WHAT was sent, not just the response.
 */
export const recordedTransport = (inner?: HttpTransport): RecordedTransport => {
  const requests: HttpRequest[] = [];
  const transport: HttpTransport = {
    request: async (req: HttpRequest): Promise<HttpResponse> => {
      requests.push(req);
      if (inner !== undefined) return inner.request(req);
      return {
        statusCode: 200,
        headers: {},
        body: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      };
    },
  };
  return { transport, requests };
};

/**
 * Progress event captured by `recordingProgress`. The test fixture stores a
 * compact, JSON-friendly trace so `expect(events).toEqual([...])` works
 * without custom matchers.
 */
export type ProgressEvent =
  | { readonly kind: 'start'; readonly op: string; readonly total?: number }
  | {
      readonly kind: 'update';
      readonly op: string;
      readonly current: number;
      readonly total?: number;
      readonly text?: string;
    }
  | { readonly kind: 'end'; readonly op: string };

export interface RecordingProgress {
  readonly reporter: ProgressReporter;
  readonly events: ReadonlyArray<ProgressEvent>;
}

/**
 * Test fixture for command-level progress assertions. Returns a reporter that
 * pushes every call into a captured array. The shape kills SwitchOmit mutants
 * (every method emits a distinct kind) and lets tests assert ordering with
 * straight `.toEqual` comparisons.
 */
export const recordingProgress = (): RecordingProgress => {
  const events: ProgressEvent[] = [];
  return {
    reporter: {
      start: (op, total) => {
        events.push(total !== undefined ? { kind: 'start', op, total } : { kind: 'start', op });
      },
      update: (op, current, total, text) => {
        events.push({
          kind: 'update',
          op,
          current,
          ...(total !== undefined ? { total } : {}),
          ...(text !== undefined ? { text } : {}),
        });
      },
      end: (op) => {
        events.push({ kind: 'end', op });
      },
    },
    events,
  };
};

/** Replace `ctx.progress` with the given reporter for command-progress tests. */
export const withProgress = (ctx: Context, reporter: ProgressReporter): Context => ({
  ...ctx,
  progress: reporter,
});

/**
 * A Context with no work tree — `layout.bare === true`, `layout.workDir`
 * absent. Bareness is fixed at Context construction now (not re-derived from
 * config on every call), so a test that wants a work-tree gate to fire must
 * shape the layout directly rather than writing `core.bare = true` into the
 * in-memory config file (which no command re-reads for this purpose).
 */
export const asBareContext = (ctx: Context): Context => {
  const { workDir: _workDir, ...bareLayout } = ctx.layout;
  return { ...ctx, layout: { ...bareLayout, bare: true } };
};

const collectFiles = async (
  ctx: Context,
  dir: string,
  into: Map<string, string>,
): Promise<void> => {
  for (const entry of await ctx.fs.readdir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) await collectFiles(ctx, path, into);
    else if (entry.isFile) into.set(path, Buffer.from(await ctx.fs.read(path)).toString('base64'));
  }
};

/** Every file under the work tree (git dir included) keyed by path, for before/after equality. */
export const snapshotFiles = async (ctx: Context): Promise<ReadonlyMap<string, string>> => {
  const files = new Map<string, string>();
  await collectFiles(ctx, ctx.layout.workDir ?? ctx.layout.gitDir, files);
  return files;
};

/** Makes the primary object source refuse to load; returns the error it rejects with. */
export const failSourceLoad = async (ctx: Context): Promise<Error> => {
  const loadError = new Error('source cannot load');
  const store = await getObjectStore(ctx);
  vi.spyOn(store.primary.registry, 'assertLoadable').mockRejectedValue(loadError);
  return loadError;
};

export interface ScriptedHookCall {
  readonly name: HookName;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
  /** Bytes of `args[0]` at call time, when it is a file the hook may read. */
  readonly file?: string;
}

export interface HookScript {
  readonly exitCode?: number;
  /** Restricts `exitCode` to the calls whose arguments match; every other call exits 0. */
  readonly refuseWhen?: (args: ReadonlyArray<string>) => boolean;
  /** The hook is not installed: the runner reports `skipped` and runs nothing. */
  readonly installed?: false;
  /** Text written over `args[0]` after the call is recorded. */
  readonly rewrite?: string;
  /** Arbitrary side effect, e.g. writing and staging a file. */
  readonly effect?: (ctx: Context) => Promise<void>;
}

const readableFile = async (
  ctx: Context,
  path: string | undefined,
): Promise<string | undefined> => {
  if (path === undefined || !path.startsWith('/')) return undefined;
  return (await ctx.fs.exists(path)) ? ctx.fs.readUtf8(path) : undefined;
};

/**
 * A hook runner that records every call (with the bytes of the message file
 * as the hook saw it) and runs per-hook effects and exit codes. The context
 * is read lazily because the runner is wired into the context it serves.
 */
export const scriptedHookRunner = (
  getCtx: () => Context,
  script: Partial<Record<HookName, HookScript>> = {},
): { readonly runner: HookRunner; readonly log: ScriptedHookCall[] } => {
  const log: ScriptedHookCall[] = [];
  const runner: HookRunner = {
    run: async (request) => {
      const ctx = getCtx();
      const file = await readableFile(ctx, request.args[0]);
      log.push({
        name: request.name,
        args: request.args,
        stdin: request.stdin,
        ...(file === undefined ? {} : { file }),
      });
      const step = script[request.name];
      if (step?.installed === false) return { kind: 'skipped' };
      if (step?.rewrite !== undefined)
        await ctx.fs.writeUtf8(request.args[0] as string, step.rewrite);
      await step?.effect?.(ctx);
      const refused = step?.refuseWhen?.(request.args) ?? true;
      return { kind: 'ran', exitCode: refused ? (step?.exitCode ?? 0) : 0, stdout: '', stderr: '' };
    },
  };
  return { runner, log };
};
