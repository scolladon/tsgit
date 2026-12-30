/**
 * Dependency-injection tests for `NodeFileSystem`.
 *
 * All tests here inject a fake `FsOperations` into the `NodeFileSystem`
 * constructor; `node-fs-fakes.ts` holds the fakes and the reason there is
 * no `vi.mock` here.
 *
 * Compare with `node-file-system.test.ts` which runs the cross-adapter
 * `FileSystemContract` suite against the REAL filesystem.
 */
import * as fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  FsOperations,
  SyncFsOperations,
} from '../../../../src/adapters/node/fs-operations.js';
import {
  mapConcurrent,
  NodeFileSystem,
  realpathNearestExisting,
} from '../../../../src/adapters/node/node-file-system.js';
import {
  posixPolicy,
  utf8NamesPolicy,
  windowsPolicy,
} from '../../../../src/adapters/node/path-policy.js';
import type { SyncIoPolicy, TurnBudget } from '../../../../src/adapters/node/sync-io-budget.js';
import { errorDataCode } from '../../../../src/domain/error-data-code.js';
import { TsgitError } from '../../../../src/domain/index.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import { dataFor } from '../../../fixtures/tsgit-error-data.js';
import {
  eacces,
  eexist,
  einval,
  eloop,
  enoent,
  enotdir,
  entry,
  fakeFsOps,
  fakeSyncFsOps,
  fakeSyncIoPolicy,
  fakeWriteHandle,
  listed,
} from './node-fs-fakes.js';

// Stryker's vitest runner does not apply the config's restoreMocks; spies
// (Buffer.allocUnsafeSlow among them) would otherwise leak into later rows.
afterEach(() => {
  vi.restoreAllMocks();
});

/** A fabricated `NodeJS.ErrnoException` carrying an arbitrary `code`. */
const errnoOf = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

/** A minimal bigint-shaped stat answer, sufficient for `mapStat`. */
const bigintFileStat = {
  ctimeMs: BigInt(0),
  mtimeMs: BigInt(0),
  dev: BigInt(0),
  ino: BigInt(0),
  mode: BigInt(0o100644),
  uid: BigInt(0),
  gid: BigInt(0),
  size: BigInt(0),
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
};

/** `bigintFileStat`'s directory twin — reports a plain directory, not a file. */
const bigintDirStat = {
  ...bigintFileStat,
  mode: BigInt(0o040755),
  isFile: () => false,
  isDirectory: () => true,
};

/**
 * A `statSync`/`lstatSync`-shaped fake told apart by the options it
 * receives: the non-throwing miss probe passes `throwIfNoEntry: false`
 * (`onMiss` backs it), the disambiguating parent probe never does
 * (`onParent` backs it, and a returned `Error` throws instead of resolving).
 * Cast once here (matching the wider `fakeSyncFsOps`/`fakeFsOps` pattern of
 * simplifying Node's real, heavily overloaded signatures) rather than at
 * every call site.
 */
const missAwareStat = (
  onMiss: () => unknown,
  onParent: () => unknown,
): SyncFsOperations['statSync'] =>
  vi.fn((_p: unknown, opts?: { readonly throwIfNoEntry?: boolean }) => {
    const outcome = opts?.throwIfNoEntry === false ? onMiss() : onParent();
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }) as unknown as SyncFsOperations['statSync'];

/** Every errno row `mapErrno` maps, shared across the sync-arm suites below. */
const ERRNO_TABLE = [
  { code: 'ENOENT', expectedCode: 'FILE_NOT_FOUND' },
  { code: 'ENOTDIR', expectedCode: 'NOT_A_DIRECTORY' },
  { code: 'EACCES', expectedCode: 'PERMISSION_DENIED' },
  { code: 'EPERM', expectedCode: 'PERMISSION_DENIED' },
  { code: 'ELOOP', expectedCode: 'PERMISSION_DENIED' },
  { code: 'EISDIR', expectedCode: 'PERMISSION_DENIED' },
  { code: 'ENOTSUP', expectedCode: 'UNSUPPORTED_OPERATION' },
] as const;

describe('NodeFileSystem — realpathForCreation parent-realpath LRU (DI)', () => {
  const fileStat = {
    ctimeMs: BigInt(0),
    mtimeMs: BigInt(0),
    dev: BigInt(0),
    ino: BigInt(0),
    mode: BigInt(0o100644),
    uid: BigInt(0),
    gid: BigInt(0),
    size: BigInt(0),
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };

  describe('Given two writes into the same parent', () => {
    describe('When the second fires', () => {
      it('Then realpath(parent) is invoked exactly once', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
          realpath: realpathSpy,
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act — two writes into /root/sub
        await sut.write('/root/sub/a.bin', new Uint8Array([1]));
        await sut.write('/root/sub/b.bin', new Uint8Array([2]));

        // Assert
        const parentCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        );
        expect(parentCalls.length).toBe(1);
      });
    });
  });

  describe('Given a write path with `..` segments that escape rootDir', () => {
    describe('When write fires', () => {
      it('Then containment refuses with PERMISSION_DENIED', async () => {
        // Arrange — policy.resolve collapses the `..` segments; the resolved
        // form lands outside rootDir, so containment refuses.
        const rootDir = '/root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.write('/root/sub/../../escape/leaf.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given an exists path with `..` segments that escape rootDir', () => {
    describe('When exists fires', () => {
      it('Then containment refuses with PERMISSION_DENIED', async () => {
        // Arrange — same shape as the write test but exercising the `exists`
        // code path's own containment check.
        const rootDir = '/root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.exists('/root/sub/../../escape/probe.bin');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given an exists probe on a non-existent path that escapes rootDir', () => {
    describe('When exists fires and realpath rejects the escaping path with ENOENT', () => {
      it('Then the ENOENT arm refuses with PERMISSION_DENIED instead of returning false', async () => {
        // Arrange — realpath resolves the root but rejects the escaping probe
        // with ENOENT, so exists() enters its ENOENT arm with a `resolved`
        // that lands outside BOTH the raw and canonical roots. A mutant that
        // drops either containment arm (or empties the refusal block) would
        // let the probe fall through to `return false`.
        const rootDir = '/root';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw enoent();
        });
        const fsOps = fakeFsOps({ realpath });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        let returned: boolean | undefined;
        try {
          returned = await sut.exists('/root/sub/../../escape/ghost.bin');
        } catch (err) {
          caught = err;
        }

        // Assert — the escape is refused, never silently reported absent
        expect(returned).toBeUndefined();
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given a write whose parent realpath throws a non-ENOENT errno', () => {
    describe('When the call fires', () => {
      it('Then the error propagates and nothing is cached', async () => {
        // Arrange — fsOps.realpath rejects with EACCES on the parent (e.g.,
        // the user does not have search permission). Neither cache hit nor
        // ENOENT fallback applies; the catch in realpathForCreation must
        // re-throw and let runFs map it to PERMISSION_DENIED.
        const rootDir = '/root';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw eacces();
        });
        const fsOps = fakeFsOps({ realpath });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.write('/root/sealed/leaf.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
        expect(fsOps.writeFile).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a write whose parent does not exist', () => {
    describe('When the call fires', () => {
      it('Then the slow walk-up is used and nothing is cached', async () => {
        // Arrange
        const rootDir = '/root';
        let realpathHits = 0;
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => {
          realpathHits += 1;
          if (input === rootDir) return rootDir;
          if (input === '/root/new-dir' || input === '/root/new-dir/leaf.bin') throw enoent();
          return input;
        });
        const fsOps = fakeFsOps({
          open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
          realpath: realpathSpy,
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.write('/root/new-dir/leaf.bin', new Uint8Array([1]));

        // Assert — the LRU never recorded the missing parent. The second
        // write must perform the same call sequence:
        //   1× realpathForCreation try (parent → ENOENT)
        //   3× realpathNearestExisting walk (leaf → ENOENT, parent → ENOENT, root → ok)
        // Total: 4 calls. A mutant that quietly cached the ENOENT result
        // (or that reused the prior call's resolution) would surface as a
        // lower count here.
        realpathHits = 0;
        await sut.write('/root/new-dir/leaf.bin', new Uint8Array([2]));
        expect(realpathHits).toBe(4);
      });
    });
  });

  describe('Given a cached parent', () => {
    describe('When rmRecursive runs', () => {
      it('Then the cache is cleared and a follow-up write re-realpaths', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
          realpath: realpathSpy,
          lstat: vi.fn().mockResolvedValue(fileStat),
          rm: vi.fn().mockResolvedValue(undefined),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.write('/root/sub/a.bin', new Uint8Array([1]));
        const beforeRmCount = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        ).length;
        await sut.rmRecursive('/root/sub/a.bin');
        await sut.write('/root/sub/b.bin', new Uint8Array([2]));

        // Assert — `/root/sub` realpath count after the full sequence:
        //   1 from the first write (cache miss → set)
        //   0 from rmRecursive's write guard — the parent realpath cache is
        //     SHARED across every write surface, so this lookup HITS the
        //     entry the first write set
        //   1 from the second write (cache was cleared by rmRecursive → miss)
        // Total: 2. Pinning the count still kills mutants that would skip
        // invalidation (afterCount would stay at 1 — the second write would
        // also hit the still-populated cache) or invalidate too eagerly
        // (afterCount would jump to 3+).
        const afterCount = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        ).length;
        expect(beforeRmCount).toBe(1);
        expect(afterCount).toBe(2);
      });
    });
  });
});

describe('NodeFileSystem — normalised-root cache (DI)', () => {
  describe('Given many containment-checking calls', () => {
    describe('When fired in sequence', () => {
      it('Then policy.normalizeForCompare runs at most once per constant parent', async () => {
        // Arrange — wrap the policy's normalizeForCompare in a spy. The cache
        // memoises the rootDir + canonical-root forms across all calls, so
        // across N exists() invocations the parents normalise exactly twice
        // (rootDir + canonicalRoot), regardless of N.
        const rootDir = 'C:\\Canonical\\Root';
        const normalizeSpy = vi.fn((p: string) => p.toLowerCase());
        const spyPolicy = { ...windowsPolicy, normalizeForCompare: normalizeSpy };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: spyPolicy, fsOps: fsOps });

        // Act — 10 exists() calls; each one normalises only the child.
        for (let i = 0; i < 10; i++) {
          await sut.exists(`${rootDir}\\file-${i}.bin`);
        }

        // Assert — calls split into two groups:
        //   - Constant parents (rootDir + canonicalRoot) normalised exactly 2 times.
        //   - Each child path normalised by both the post-realpath check and
        //     (for the ENOENT-free happy path) once more. Tolerate ≤ 3 calls per
        //     child but pin the parent count strictly.
        const parentCalls = normalizeSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === rootDir,
        );
        expect(parentCalls.length).toBe(2);
      });
    });
  });
});

describe('NodeFileSystem — canonical-root cache (DI)', () => {
  describe('Given two sequential `exists` calls', () => {
    describe('When the second runs', () => {
      it('Then realpath(rootDir) is invoked at most once for the root', async () => {
        // Arrange
        const rootDir = 'C:\\canonical\\root';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw enoent();
        });
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: windowsPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        // Act
        await sut.exists('C:\\canonical\\root\\a');
        await sut.exists('C:\\canonical\\root\\b');

        // Assert
        const rootCalls = realpath.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === rootDir,
        );
        expect(rootCalls.length).toBe(1);
      });
    });
  });

  describe('Given concurrent `exists` calls', () => {
    describe('When they fire', () => {
      it('Then realpath(rootDir) is invoked at most once (promise dedupe)', async () => {
        // Arrange
        const rootDir = 'C:\\canonical\\concurrent';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw enoent();
        });
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: windowsPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        // Act
        await Promise.all([
          sut.exists('C:\\canonical\\concurrent\\a'),
          sut.exists('C:\\canonical\\concurrent\\b'),
          sut.exists('C:\\canonical\\concurrent\\c'),
        ]);

        // Assert
        const rootCalls = realpath.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === rootDir,
        );
        expect(rootCalls.length).toBe(1);
      });
    });
  });

  describe('Given a not-yet-existing root beneath a symlinked ancestor', () => {
    describe('When a file is created under that root', () => {
      it('Then the canonical prefix derives from the nearest existing ancestor and the write is admitted', async () => {
        // Arrange — the `worktree add` shape on macOS: the target root
        // `C:\canonical\missing` does not exist yet and its parent
        // `C:\canonical` is a symlink to `C:\real`. Dropping the missing
        // root's canonical prefix would deny the realpathed leaf
        // (`C:\real\missing\f`); deriving it via the nearest existing
        // ancestor admits it.
        const rootDir = 'C:\\canonical\\missing';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === 'C:\\canonical') return 'C:\\real';
          throw enoent();
        });
        const fsOps = fakeFsOps({ realpath });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        await sut.writeUtf8('C:\\canonical\\missing\\f', 'x');

        // Assert
        expect(fsOps.writeFile).toHaveBeenCalledTimes(1);
        const [writtenPath] = (fsOps.writeFile as ReturnType<typeof vi.fn>).mock.calls[0] as [
          string,
        ];
        expect(writtenPath).toBe('C:\\real\\missing\\f');
      });
    });
  });

  describe('Given two sequential `lstat`-driving calls', () => {
    describe('When the second runs', () => {
      it('Then realpath(rootDir) is invoked exactly once (synchronous cached fast-path)', async () => {
        // Arrange — the first lstat resolves the canonical root and populates
        // the synchronous `resolvedRootSet` field; the second lstat must be
        // served from that field without re-awaiting `loadRootSet()`.
        const rootDir = '/root';
        const realpath = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          realpath,
          lstat: vi.fn().mockResolvedValue({
            ctimeMs: BigInt(0),
            mtimeMs: BigInt(0),
            dev: BigInt(0),
            ino: BigInt(0),
            mode: BigInt(0o100644),
            uid: BigInt(0),
            gid: BigInt(0),
            size: BigInt(0),
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
          }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act — `lstat` never realpaths its own leaf or parent (lexical,
        // syscall-free `resolveRead`); the only `realpath` this can ever
        // trigger is the one-time canonical-root resolution.
        await sut.lstat('/root/sub/a');
        await sut.lstat('/root/sub/b');

        // Assert
        const rootCalls = realpath.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === rootDir,
        );
        expect(rootCalls.length).toBe(1);
      });
    });
  });

  describe('Given the first canonical-root resolution rejects with a non-ENOENT errno', () => {
    describe('When a later `lstat`-driving call runs', () => {
      it('Then the error surfaces and the canonical root is retried', async () => {
        // Arrange — pins the `.catch` arm of `loadRootSet`: an errno that is
        // NOT ENOENT (a missing root is legitimately tolerated) must never be
        // swallowed, and must leave `resolvedRootSet` `undefined` so the
        // guard's `if` branch re-awaits `loadRootSet()` on the next call
        // instead of trusting a stale/never-set field.
        const rootDir = '/root';
        let callCount = 0;
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) {
            callCount += 1;
            if (callCount === 1) throw eacces();
            return rootDir;
          }
          return input;
        });
        const fsOps = fakeFsOps({
          realpath,
          lstat: vi.fn().mockResolvedValue({
            ctimeMs: BigInt(0),
            mtimeMs: BigInt(0),
            dev: BigInt(0),
            ino: BigInt(0),
            mode: BigInt(0o100644),
            uid: BigInt(0),
            gid: BigInt(0),
            size: BigInt(0),
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
          }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act — `loadRootSet()`'s rejection propagates raw (it is awaited
        // BEFORE `resolveRead`'s containment check), so the first call
        // rejects with the underlying EACCES; the second succeeds once the
        // canonical root resolves.
        let firstCaught: unknown;
        try {
          await sut.lstat('/root/sub/a');
        } catch (err) {
          firstCaught = err;
        }
        let secondCaught: unknown;
        try {
          await sut.lstat('/root/sub/b');
        } catch (err) {
          secondCaught = err;
        }

        // Assert
        expect(firstCaught).toBeInstanceOf(Error);
        expect((firstCaught as NodeJS.ErrnoException).code).toBe('EACCES');
        expect(secondCaught).toBeUndefined();
        const rootCalls = realpath.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === rootDir,
        );
        expect(rootCalls.length).toBe(2);
      });
    });
  });
});

describe('NodeFileSystem — pre-resolved roots (DI)', () => {
  describe('Given a NodeFileSystem told its roots are already resolved', () => {
    describe('When the first path-taking call resolves the root set', () => {
      it('Then fsOps.realpath is never called', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem([rootDir], {
          pathPolicy: posixPolicy,
          fsOps: fsOps,
          rootsArePreResolved: true,
        });

        // Act
        await sut.exists(`${rootDir}/file.txt`);

        // Assert
        expect(realpathSpy).not.toHaveBeenCalled();
      });
    });

    describe('When a path outside the raw root is resolved', () => {
      it('Then it is still refused — skipping the realpath never widens the root set', async () => {
        // Arrange
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const sut = new NodeFileSystem(['/root'], {
          pathPolicy: posixPolicy,
          fsOps: fsOps,
          rootsArePreResolved: true,
        });

        // Act
        let caught: unknown;
        try {
          await sut.readUtf8('/elsewhere/secret.txt');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given a NodeFileSystem NOT told its roots are already resolved', () => {
    describe('When the first path-taking call resolves the root set', () => {
      it('Then fsOps.realpath is called exactly once per root', async () => {
        // Arrange
        const rootA = '/root-a';
        const rootB = '/root-b';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem([rootA, rootB], { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.exists(`${rootA}/file.txt`);

        // Assert
        expect(realpathSpy).toHaveBeenCalledTimes(2);
        expect(realpathSpy).toHaveBeenCalledWith(rootA);
        expect(realpathSpy).toHaveBeenCalledWith(rootB);
      });
    });
  });

  describe('Given a root whose realpath would resolve to a BROADER path', () => {
    describe('When the adapter is told the roots are already resolved', () => {
      it('Then the containment set stays the raw prefix — the flag cannot widen it', async () => {
        // Arrange — were the adapter to accept a caller-supplied resolved
        // VALUE, `/` would enter the prefix set and admit everything. The
        // flag only ever skips recomputing the same prefixes.
        const fsOps = fakeFsOps({ realpath: vi.fn().mockResolvedValue('/') });
        const sut = new NodeFileSystem(['/root'], {
          pathPolicy: posixPolicy,
          fsOps: fsOps,
          rootsArePreResolved: true,
        });

        // Act
        let caught: unknown;
        try {
          await sut.readUtf8('/outside/file.txt');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });
});

describe('NodeFileSystem.resolveWrite — settled root-set fast path (DI)', () => {
  // `resolveWrite` reads `this.resolvedRootSet ?? (await this.loadRootSet())`
  // directly — the same idiom every read surface already used — instead of
  // going through a `private async resolveRootSet()` wrapper that allocated
  // a promise on every call even once the root set had settled. A raw call
  // count on `realpath(rootDir)` can't distinguish the two implementations
  // (both memoise the canonicalising `realpath` itself); what's pinned here
  // is the observable contract: the very first write still lazily resolves
  // the root set, every later write reuses it, and the loader underneath
  // runs exactly once regardless of how many writes follow.
  describe('Given a fresh adapter', () => {
    describe('When the first write fires', () => {
      it('Then it still resolves the root set and succeeds (lazy-load path)', async () => {
        // Arrange
        const rootDir = '/root';
        const open = vi.fn().mockImplementation(async () => fakeWriteHandle());
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.write('/root/first.bin', new Uint8Array([1]));

        // Assert
        expect(open).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given N writes from a fresh adapter', () => {
    describe('When they fire in sequence', () => {
      it('Then every write succeeds and the root-set loader (realpath(rootDir)) runs exactly once', async () => {
        // Arrange
        const rootDir = '/root';
        const open = vi.fn().mockImplementation(async () => fakeWriteHandle());
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          open,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const writeCount = 5;

        // Act — first write hits the lazy-load arm, the rest hit the
        // settled fast arm. Targets sit under `/root/sub` (not `/root`
        // itself) so the root-set canonicalisation's `realpath(rootDir)`
        // stays distinct from the separate parent-realpath cache's own
        // `realpath('/root/sub')` lookups.
        for (let i = 0; i < writeCount; i += 1) {
          await sut.write(`/root/sub/leaf-${i}.bin`, new Uint8Array([i]));
        }

        // Assert
        expect(open).toHaveBeenCalledTimes(writeCount);
        const rootCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === rootDir,
        );
        expect(rootCalls.length).toBe(1);
      });
    });
  });
});

describe('NodeFileSystem — guarded canonical-root await, first-call resolution (DI)', () => {
  describe('Given a fresh adapter', () => {
    describe('When the first FS op is a read (resolveRead)', () => {
      it('Then it resolves the canonical root before checking containment', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          readFile: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3])),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.read('/root/leaf.bin');

        // Assert — the guarded `if (normalizedCanonicalRoot === undefined)`
        // still resolves the canonical root on the first call. A `→false`
        // (never-await) mutant would leave the field undefined, and the
        // non-null-asserting getter would read `undefined`, corrupting the
        // containment verdict.
        expect(result).toEqual(new Uint8Array([1, 2, 3]));
        expect(realpathSpy.mock.calls.some(([arg]: readonly unknown[]) => arg === rootDir)).toBe(
          true,
        );
      });
    });

    describe('When the first FS op is exists', () => {
      it('Then it resolves the canonical root before checking containment', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          stat: vi.fn().mockResolvedValue({}),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.exists('/root/leaf.bin');

        // Assert
        expect(result).toBe(true);
        expect(realpathSpy.mock.calls.some(([arg]: readonly unknown[]) => arg === rootDir)).toBe(
          true,
        );
      });
    });

    describe('When the first FS op is symlink with an absolute canonical-root-only target', () => {
      it('Then it resolves the canonical root before validating the target', async () => {
        // Arrange — the absolute-target branch is the only path in `symlink`
        // that reaches `getCanonicalRoot`. The target is contained by the
        // CANONICAL root only (realpath(rootDir) differs from the raw rootDir),
        // so it is load-bearing on the canonical disjunct: a never-await mutant
        // that leaves `normalizedCanonicalRoot` undefined makes the dual-root OR
        // refuse this legitimate target, so `symlink` never runs — killed.
        const rootDir = '/root';
        const canonicalRoot = '/canon';
        const target = '/canon/target.txt';
        const link = '/root/sub/link.txt';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return canonicalRoot;
          if (input === '/root/sub') return '/root/sub';
          if (input === target) return target;
          throw enoent();
        });
        const symlinkOp = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          symlink: symlinkOp,
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.symlink(target, link);

        // Assert — succeeds only when the canonical root was resolved: the
        // target is outside the raw root and inside the canonical root.
        expect(symlinkOp).toHaveBeenCalledWith(target, link);
      });
    });
  });
});

describe('NodeFileSystem — resolveRead dual-root OR disjuncts (DI)', () => {
  describe('Given a path contained by the RAW root only (canonical root differs)', () => {
    describe('When read is called', () => {
      it('Then it passes (no throw)', async () => {
        // Arrange — the canonical root (realpath(rootDir)) resolves to a
        // DIFFERENT directory than the raw rootDir string. The requested
        // leaf lives under the raw root only; its own realpath stays under
        // the raw root too (no short-name flip on the leaf itself). Dropping
        // the raw-root disjunct of the containment OR would make this throw.
        const rootDir = '/root-raw';
        const canonicalRoot = '/canon';
        const leaf = '/root-raw/leaf.bin';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return canonicalRoot;
          return input;
        });
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          readFile: vi.fn().mockResolvedValue(Buffer.from([9])),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.read(leaf);

        // Assert
        expect(result).toEqual(new Uint8Array([9]));
      });
    });
  });

  describe('Given a path contained by the CANONICAL root only (raw root differs)', () => {
    describe('When read is called', () => {
      it('Then it passes (no throw)', async () => {
        // Arrange — mirror image: the raw rootDir string does NOT textually
        // contain the requested absolute path, but that path lives under the
        // canonical root (realpath(rootDir)). Dropping the canonical-root
        // disjunct of the containment OR would make this throw.
        const rootDir = '/root-raw';
        const canonicalRoot = '/canon';
        const leaf = '/canon/leaf.bin';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return canonicalRoot;
          return input;
        });
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          readFile: vi.fn().mockResolvedValue(Buffer.from([7])),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.read(leaf);

        // Assert
        expect(result).toEqual(new Uint8Array([7]));
      });
    });
  });
});

describe('NodeFileSystem — openWithNoFollow Windows symlink refusal (DI)', () => {
  describe('Given Windows host, symlink leaf', () => {
    describe('When openWithNoFollow(write) is called', () => {
      it('Then PERMISSION_DENIED is thrown without invoking the underlying open', async () => {
        // Arrange — the write-mode flag-selection arm of openWithNoFollow
        // was only exercised by the POSIX-only locked-directory integration
        // test. Cross-platform coverage via DI: the upfront symlink check
        // (caseInsensitive + isSymlinkLeaf) fires regardless of mode and
        // refuses the open before any flag selection happens.
        const root = 'C:\\canonical\\win-symlink-write';
        const link = 'C:\\canonical\\win-symlink-write\\link';
        const openOp = vi.fn().mockResolvedValue({ close: async () => undefined });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => true }),
          open: openOp,
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(link, 'write');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
        expect(openOp).not.toHaveBeenCalled();
      });
    });
    describe('When open rejects with EACCES', () => {
      it('Then openWithNoFollow throws PERMISSION_DENIED', async () => {
        // Arrange
        const root = 'C:\\canonical\\win-symlink';
        const link = 'C:\\canonical\\win-symlink\\link';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => true }),
          open: vi.fn().mockRejectedValue(eacces()),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(link, 'read');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given Windows host, regular file (no symlink)', () => {
    describe('When open rejects with EACCES', () => {
      it('Then PERMISSION_DENIED is still thrown (via mapErrno)', async () => {
        // Arrange — a real EACCES on a regular file should surface as
        // PERMISSION_DENIED through mapErrno's EACCES arm, NOT via the
        // symlink-refusal discriminator.
        const root = 'C:\\canonical\\win-regular';
        const file = 'C:\\canonical\\win-regular\\locked';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockRejectedValue(eacces()),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(file, 'read');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given Windows host', () => {
    describe('When lstat itself throws (TOCTOU race)', () => {
      it('Then isSymlinkLeaf returns false and the open error surfaces unchanged', async () => {
        // Arrange — lstat rejects (file was deleted between `resolveWrite`
        // and `isSymlinkLeaf`). `isSymlinkLeaf` catches and returns false;
        // the post-open error then surfaces as PERMISSION_DENIED via
        // mapErrno's EACCES arm.
        const root = 'C:\\canonical\\win-lstat-race';
        const file = 'C:\\canonical\\win-lstat-race\\race';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockRejectedValue(enoent()),
          open: vi.fn().mockRejectedValue(eacces()),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(file, 'read');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
    describe('When lstat throws ENOENT (TOCTOU) and open succeeds', () => {
      it('Then openWithNoFollow returns the handle (isSymlinkLeaf ENOENT must return false, NOT true)', async () => {
        // Arrange — distinguishes the `isSymlinkLeaf` ENOENT-return mutant.
        // Mutating `return false` to `return true` would cause the upfront
        // line 435 check to throw `permissionDenied` before open runs. With
        // open succeeding, only the unmutated path returns a usable handle.
        const root = 'C:\\canonical\\win-lstat-race-open-ok';
        const file = 'C:\\canonical\\win-lstat-race-open-ok\\survivor';
        const fakeHandle = { close: vi.fn().mockResolvedValue(undefined) };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockRejectedValue(enoent()),
          open: vi.fn().mockResolvedValue(fakeHandle),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        const handle = await sut.openWithNoFollow(file, 'read');
        await handle.close();

        // Assert — open was reached and a handle was returned. A mutant that
        // flipped `return false` to `return true` in isSymlinkLeaf's ENOENT
        // arm would have thrown `permissionDenied` upfront.
        expect(fsOps.open).toHaveBeenCalledTimes(1);
        expect(fakeHandle.close).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given Windows host, regular file', () => {
    describe('When open rejects with EISDIR (mapErrno → UNSUPPORTED_OPERATION)', () => {
      it('Then the catch-block discriminator rewraps to PERMISSION_DENIED', async () => {
        // Arrange — distinguishes the `isWindowsSymlinkRefusal` rewrap path.
        // With the unmutated discriminator, an UNSUPPORTED_OPERATION
        // mapped error gets rewrapped to PERMISSION_DENIED. A mutation that
        // skips the rewrap (`if (false)`, emptied block, hard-coded
        // `isSymlinkLeaf=false`) would surface UNSUPPORTED_OPERATION instead.
        const eisdir = (): NodeJS.ErrnoException =>
          Object.assign(new Error('is a directory'), { code: 'EISDIR' });
        const root = 'C:\\canonical\\win-rewrap';
        const file = 'C:\\canonical\\win-rewrap\\target';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockRejectedValue(eisdir()),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(file, 'read');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given POSIX host, symlink leaf', () => {
    describe('When open rejects with ELOOP', () => {
      it('Then openWithNoFollow throws PERMISSION_DENIED (via mapErrno)', async () => {
        // Arrange
        const root = '/canonical/posix-symlink';
        const link = '/canonical/posix-symlink/link';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => true }),
          open: vi.fn().mockRejectedValue(eloop()),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(link, 'read');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe(
    'Given a hypothetical mixed policy (caseInsensitive=true, windowsSyntax=false, ' +
      'honoursNoFollow=true)',
    () => {
      describe('When openWithNoFollow(read) is called and open rejects with a generic errno', () => {
        it('Then no proactive lstat runs and the mapped error is NOT rewrapped — both re-keyed sites take the POSIX arm', async () => {
          // Arrange — before the re-key, `caseInsensitive=true` alone
          // triggered both the proactive isSymlinkLeaf lstat and the
          // isWindowsSymlinkRefusal rewrap, even though this policy's
          // `open(2)` DOES honour O_NOFOLLOW. Re-keyed to `honoursNoFollow`,
          // this mixed policy must rely on the syscall flag alone, exactly
          // like posixPolicy. `EIO` maps to UNSUPPORTED_OPERATION (mapErrno's
          // default arm), so a rewrap would be observable as PERMISSION_DENIED.
          const eio = (): NodeJS.ErrnoException =>
            Object.assign(new Error('io error'), { code: 'EIO' });
          const root = '/canonical/mixed-policy';
          const file = '/canonical/mixed-policy/target';
          const lstat = vi.fn().mockResolvedValue({ isSymbolicLink: () => true });
          const fsOps = fakeFsOps({
            realpath: vi.fn().mockImplementation(async (input: string) => input),
            lstat,
            open: vi.fn().mockRejectedValue(eio()),
          });
          const mixedPolicy = { ...posixPolicy, caseInsensitive: true };
          const sut = new NodeFileSystem(root, { pathPolicy: mixedPolicy, fsOps: fsOps });

          // Act
          let caught: unknown;
          try {
            await sut.openWithNoFollow(file, 'read');
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(lstat).not.toHaveBeenCalled();
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as InstanceType<typeof TsgitError>).data.code).toBe(
            'UNSUPPORTED_OPERATION',
          );
        });
      });
    },
  );
});

describe('NodeFileSystem — non-errno fault propagation (DI)', () => {
  describe('Given `exists` and a stat that rejects with a non-errno value', () => {
    describe('When called', () => {
      it('Then the original value rethrows unchanged', async () => {
        // Arrange — `exists` now probes existence via `fsOps.stat`, not
        // `fsOps.realpath` (which only runs once, for root canonicalisation).
        // stat rejects with a non-Error (string) so isErrnoException returns
        // false. The defensive rethrow keeps the semantic that only errno
        // faults flow through mapErrno.
        const rootDir = 'C:\\canonical\\non-errno-exists';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: vi.fn().mockRejectedValue('not-an-error'),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.exists('C:\\canonical\\non-errno-exists\\a');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBe('not-an-error');
      });
    });
  });

  describe('Given `chmod` and a parent realpath that rejects with a non-errno value', () => {
    describe('When called', () => {
      it('Then the original value rethrows unchanged', async () => {
        // Arrange — same idea but through the write guard's (`resolveWrite`)
        // catch. `chmod` always resolves through it, on every platform.
        const rootDir = 'C:\\canonical\\non-errno-read';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw 'not-an-error';
        });
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: windowsPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        // Act
        let caught: unknown;
        try {
          await sut.chmod('C:\\canonical\\non-errno-read\\sub\\a', 0o644);
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBe('not-an-error');
      });
    });
  });

  describe('Given `openWithNoFollow` on a Windows symlink leaf', () => {
    describe('When lstat rejects with a non-ENOENT errno (EACCES)', () => {
      it('Then the error rethrows (not silently swallowed)', async () => {
        // Arrange — lstat rejection with EACCES surfaces; only ENOENT is
        // safe to absorb (TOCTOU race), review.
        const root = 'C:\\canonical\\win-lstat-eacces';
        const file = 'C:\\canonical\\win-lstat-eacces\\leaf';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockRejectedValue(eacces()),
          open: vi.fn().mockResolvedValue({ close: async () => undefined }),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(file, 'read');
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(Error);
        expect((caught as NodeJS.ErrnoException).code).toBe('EACCES');
      });
    });
  });
});

describe('NodeFileSystem — 8.3 short-name parent reconciliation (DI)', () => {
  describe('Given realpath flips between short and long forms across calls', () => {
    describe('When write goes through creation containment', () => {
      it('Then it succeeds (canonical-root containment passes)', async () => {
        // Arrange — simulates the GHA Windows runner: realpath of the rootDir
        // returns the long-name form, while realpath of the leaf parent (the
        // same short string but called from the realpathNearestExisting walk)
        // returns the short form back. Containment must canonicalise both
        // sides and accept either spelling.
        const shortRoot = 'C:\\Users\\RUNNER~1\\Temp\\tsgit-AbCd';
        const longRoot = 'C:\\Users\\runneradmin\\Temp\\tsgit-AbCd';
        const childShort = 'C:\\Users\\RUNNER~1\\Temp\\tsgit-AbCd\\a.bin';
        let realpathHits = 0;

        const fsOps = fakeFsOps({
          open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input !== shortRoot) throw enoent();
            realpathHits += 1;
            // First call: getCanonicalRoot → long-name canonical form.
            // Second call: realpathNearestExisting walks up from the leaf and
            // calls realpath on the parent again. Windows is documented to
            // return either form depending on the API path; simulate the
            // "didn't expand this time" outcome by returning the short form.
            return realpathHits === 1 ? longRoot : shortRoot;
          }),
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.write(childShort, new Uint8Array([1, 2, 3]));
        } catch (err) {
          caught = err;
        }

        // Assert — write succeeds despite the short↔long flip; both realpath
        // call sites fire exactly once (canonical-root + walk-up). Pinning
        // the count to 2 kills mutants that would skip or duplicate one of
        // the two sites.
        expect(caught).toBeUndefined();
        expect(realpathHits).toBe(2);
        expect(fsOps.open).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a read on a path that resolves outside rootDir', () => {
    describe('When the canonical roots both reject it', () => {
      it('Then PERMISSION_DENIED is thrown (containment is load-bearing)', async () => {
        // Arrange — sibling negative case to the happy-path test above. Uses
        // `read` so `resolveRead`'s lexical containment check fires (a write
        // surface would surface FILE_NOT_FOUND first because the walk-up
        // segments don't exist in the mock — equally valid security
        // behaviour, but it would muddy what this test is pinning).
        const shortRoot = 'C:\\Users\\RUNNER~1\\Temp\\tsgit-AbCd';
        const longRoot = 'C:\\Users\\runneradmin\\Temp\\tsgit-AbCd';
        const outsidePath = 'C:\\elsewhere\\evil.bin';

        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            return input;
          }),
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.read(outsidePath);
        } catch (err) {
          caught = err;
        }

        // Assert — containment refuses the out-of-tree absolute path BEFORE
        // any I/O reaches `readFile`. If a mutation silently disabled
        // `resolveRead`'s containment check, this would surface a different
        // error (or none).
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
        expect(fsOps.readFile).not.toHaveBeenCalled();
      });
    });
  });
});

describe('NodeFileSystem — Windows-mocked containment (DI)', () => {
  describe('Given canonical-root realpath returns a long-name form', () => {
    describe('When `exists` runs against a short-name child', () => {
      it('Then `exists` returns true', async () => {
        // Arrange
        const shortRoot = 'C:\\Users\\RUNNER~1\\Temp\\tsgit';
        const longRoot = 'C:\\Users\\runneradmin\\Temp\\tsgit';
        const child = 'C:\\Users\\RUNNER~1\\Temp\\tsgit\\file.bin';
        const childCanonical = 'C:\\Users\\runneradmin\\Temp\\tsgit\\file.bin';

        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            if (input === child) return childCanonical;
            throw enoent();
          }),
          stat: vi.fn().mockResolvedValue({}),
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        const result = await sut.exists(child);

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given Windows host', () => {
    describe('When `exists` is called with a sibling outside the canonical root', () => {
      it('Then PERMISSION_DENIED is thrown', async () => {
        // Arrange
        const shortRoot = 'C:\\Users\\RUNNER~1\\Temp\\tsgit';
        const longRoot = 'C:\\Users\\runneradmin\\Temp\\tsgit';
        const sibling = 'C:\\Users\\RUNNER~1\\Temp\\tsgit-evil\\loot';
        const siblingCanonical = 'C:\\Users\\runneradmin\\Temp\\tsgit-evil\\loot';

        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            if (input === sibling) return siblingCanonical;
            throw enoent();
          }),
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.exists(sibling);
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
    describe('When the child path differs only in case', () => {
      it('Then `exists` returns true', async () => {
        // Arrange — both root and child case-fold to the same string.
        const root = 'C:\\Users\\Foo\\tsgit';
        const child = 'c:\\users\\foo\\tsgit\\sub\\file.bin';

        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: vi.fn().mockResolvedValue({}),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        const result = await sut.exists(child);

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given Windows host and a non-existent long-form child inside the canonical root', () => {
    describe('When `exists` is called', () => {
      it('Then returns false (canonicalRoot operand of the OR)', async () => {
        // Arrange
        const shortRoot = 'C:\\Users\\RUNNER~1\\Temp\\tsgit';
        const longRoot = 'C:\\Users\\runneradmin\\Temp\\tsgit';
        const longChild = 'C:\\Users\\runneradmin\\Temp\\tsgit\\missing.bin';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            throw enoent();
          }),
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        const result = await sut.exists(longChild);

        // Assert — accepted via canonicalRoot operand.
        expect(result).toBe(false);
      });
    });
  });

  describe('Given Windows host and a non-existent short-form child inside the raw root', () => {
    describe('When `exists` is called', () => {
      it('Then returns false (raw-rootDir operand of the OR)', async () => {
        // Arrange — symmetric to the test above.
        const shortRoot = 'C:\\Users\\RUNNER~1\\Temp\\tsgit';
        const longRoot = 'C:\\Users\\runneradmin\\Temp\\tsgit';
        const shortChild = 'C:\\Users\\RUNNER~1\\Temp\\tsgit\\missing.bin';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            throw enoent();
          }),
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        const result = await sut.exists(shortChild);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given POSIX host', () => {
    describe('When the child path differs only in case', () => {
      it('Then PERMISSION_DENIED is thrown (case-sensitive)', async () => {
        // Arrange
        const root = '/Users/Foo/tsgit';
        const child = '/users/foo/tsgit/sub/file.bin';

        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.exists(child);
        } catch (err) {
          caught = err;
        }
        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });
});

describe('realpathNearestExisting — non-ENOENT rethrow (DI)', () => {
  describe('Given the deepest realpath rejects with EACCES', () => {
    describe('When resolving', () => {
      it('Then the original errno propagates (not swallowed as ENOENT)', async () => {
        // Arrange
        const target = '/root/block/child/leaf.txt';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === target) throw eacces();
            return input;
          }),
        });

        // Act
        let caught: unknown;
        try {
          await realpathNearestExisting(target, posixPolicy, fsOps);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(Error);
        expect((caught as NodeJS.ErrnoException).code).toBe('EACCES');
      });
    });
  });
});

describe('NodeFileSystem.exists — non-ENOENT errno from stat (DI)', () => {
  describe('Given stat rejects with ENOTDIR', () => {
    describe('When exists is called', () => {
      it('Then throws NOT_A_DIRECTORY', async () => {
        // Arrange — `exists` probes existence via `fsOps.stat`, not
        // `fsOps.realpath` (which now runs only once, for root
        // canonicalisation).
        const rootDir = '/root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: vi.fn().mockRejectedValue(enotdir()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.exists('/root/block/child.txt');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('NOT_A_DIRECTORY');
      });
    });
  });

  describe('Given an in-root path whose target lies outside the canonical root', () => {
    describe('When exists is called', () => {
      it('Then it returns true (read-side containment is lexical, git parity)', async () => {
        // Arrange — simulates an in-root symlink whose target lies outside
        // every root. `exists` no longer realpaths the leaf to detect the
        // escape, so it is followed exactly like `read`/`stat`.
        const rootDir = '/root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: vi.fn().mockResolvedValue({}),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.exists('/root/escape-link');

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('NodeFileSystem.resolveWrite — non-ENOENT errno from realpath (DI)', () => {
  describe('Given `chmod` with a parent realpath rejecting ENOTDIR', () => {
    describe('When called', () => {
      it('Then throws NOT_A_DIRECTORY (mapErrno branch in resolveWrite`s catch)', async () => {
        // Arrange — `chmod` always resolves through the write guard
        // (`resolveWrite`), on every platform.
        const rootDir = '/root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === rootDir) return rootDir;
            throw enotdir();
          }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.chmod('/root/block/child.txt', 0o644);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('NOT_A_DIRECTORY');
      });
    });
  });
});

describe('resolveRead — lstat() lexical pre-check (DI)', () => {
  describe('Given lstat called against an absolute out-of-tree path', () => {
    describe('When resolveRead runs', () => {
      it('Then PERMISSION_DENIED fires BEFORE realpath(dirname)', async () => {
        // Arrange — `lstat()` never realpaths its parent at all: the lexical
        // containment check (`resolveRead`) is synchronous and syscall-free,
        // so it throws permissionDenied before any I/O on the leaf's parent
        // could even be reached. That absence is documented, not pinned by
        // a call-count assertion below: `resolveRead` has no code path that
        // ever calls `realpath('/elsewhere')`, so such an assertion could
        // never fail and would not be a regression signal.
        const rootDir = '/root';
        const outside = '/elsewhere/leaf.bin';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.lstat(outside);
        } catch (err) {
          caught = err;
        }

        // Assert — PERMISSION_DENIED is the load-bearing observable here.
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });
});

describe('NodeFileSystem — write guard parent-realpath LRU (DI)', () => {
  // Vehicle: `rm` — the parent-realpath cache this suite pins
  // (`cachedParentRealpath`) is shared by every write surface through the
  // single write guard (`resolveWrite`); `rm` exercises it with the least
  // incidental setup.

  describe('Given two rm calls on same-directory siblings', () => {
    describe('When the second fires', () => {
      it('Then realpath(dirname) is invoked exactly once', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rm('/root/sub/a');
        await sut.rm('/root/sub/b');

        // Assert
        const parentCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        );
        expect(parentCalls.length).toBe(1);
      });
    });
  });

  describe('Given rm calls in different directories', () => {
    describe('When both fire', () => {
      it('Then realpath is invoked once per distinct dirname', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rm('/root/x/a');
        await sut.rm('/root/y/a');

        // Assert
        const xCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/x',
        );
        const yCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/y',
        );
        expect(xCalls.length).toBe(1);
        expect(yCalls.length).toBe(1);
      });
    });
  });

  describe('Given an rm call populates the cache', () => {
    describe('When rmRecursive then a same-dir rm fires', () => {
      it('Then realpath(dirname) is invoked twice total', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          lstat: vi
            .fn()
            .mockResolvedValue({ isDirectory: () => false, isSymbolicLink: () => false }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rm('/root/sub/a');
        await sut.rmRecursive('/root/sub/a');
        await sut.rm('/root/sub/b');

        // Assert
        const parentCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        );
        expect(parentCalls.length).toBe(2);
      });
    });

    describe('When rename then a same-dir rm fires', () => {
      it('Then realpath(dirname) is invoked twice total', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rm('/root/sub/a');
        await sut.rename('/root/sub/a', '/root/sub/renamed');
        await sut.rm('/root/sub/b');

        // Assert
        const parentCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        );
        expect(parentCalls.length).toBe(2);
      });
    });

    describe('When atomicRename then a same-dir rm fires', () => {
      it('Then realpath(dirname) is invoked twice total (atomicRename clears the cache like rename)', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rm('/root/sub/a');
        await sut.atomicRename('/root/sub/a', '/root/sub/renamed');
        await sut.rm('/root/sub/b');

        // Assert
        const parentCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/sub',
        );
        expect(parentCalls.length).toBe(2);
      });
    });
  });

  describe('Given an rm call whose parent is ENOENT', () => {
    describe('When it fires', () => {
      it('Then nothing is cached, a later same-parent rm re-attempts, and both surface the leaf`s own FILE_NOT_FOUND', async () => {
        // Arrange — a missing parent is NOT cached and falls back to the
        // slow walk-up (`realpathNearestExisting`), same as every other
        // write surface: the containment check itself succeeds (the
        // nearest-existing ancestor is `rootDir`), and the missing leaf
        // surfaces its own FILE_NOT_FOUND from the real `fs.rm` call.
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw enoent();
        });
        const fsOps = fakeFsOps({
          realpath: realpathSpy,
          rm: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let firstCaught: unknown;
        try {
          await sut.rm('/root/missing/a');
        } catch (err) {
          firstCaught = err;
        }
        let secondCaught: unknown;
        try {
          await sut.rm('/root/missing/b');
        } catch (err) {
          secondCaught = err;
        }

        // Assert
        expect(firstCaught).toBeInstanceOf(TsgitError);
        expect((firstCaught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
        expect(secondCaught).toBeInstanceOf(TsgitError);
        expect((secondCaught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
        // Nothing was cached: each rm re-attempts `cachedParentRealpath`
        // (1 call) then re-walks via `realpathNearestExisting` (which
        // re-probes the same missing parent once more) — 2 calls per rm,
        // 4 total across both. A mutant that quietly cached the ENOENT
        // result would surface as a lower count here.
        const parentCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/missing',
        );
        expect(parentCalls.length).toBe(4);
      });
    });
  });

  describe('Given N loose-object rm calls sharing one fanout dir (object-resolver probe shape)', () => {
    describe('When each loose probe fires an rm', () => {
      it('Then realpath(fanout dir) is invoked at most once per distinct fanout dir', async () => {
        // Arrange — 5 loose-object paths under the same fanout dir, mirroring
        // the object-resolver's `looseObjectPath` layout (objects/xx/<38 hex>).
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const fanoutDir = '/root/objects/ab';

        // Act
        for (let i = 0; i < 5; i += 1) {
          await sut.rm(`${fanoutDir}/leaf${i}`);
        }

        // Assert — the fanout dir is realpath'd exactly once, not once per object.
        const fanoutCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === fanoutDir,
        );
        expect(fanoutCalls.length).toBe(1);
      });
    });

    describe('When more than the OLD 64-entry cap but within the NEW 512-entry cap of distinct fanout dirs are touched', () => {
      it('Then an already-seen dir is NOT re-realpathed (DC-9 resize regression guard)', async () => {
        // Arrange — 300 distinct fanout dirs (> old cap 64, within new cap 512).
        // If the resize regressed to the old 64-entry cap, dir #1 would be
        // evicted long before we re-touch it, forcing a second realpath.
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const fanoutDir = (n: number): string => `/root/objects/${n.toString(16).padStart(2, '0')}`;

        // Act — touch 300 distinct fanout dirs, then re-touch dir #1.
        for (let i = 0; i < 300; i += 1) {
          await sut.rm(`${fanoutDir(i)}/leaf`);
        }
        await sut.rm(`${fanoutDir(1)}/leaf-again`);

        // Assert — dir #1's realpath was invoked exactly once across the whole run.
        const dir1Calls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === fanoutDir(1),
        );
        expect(dir1Calls.length).toBe(1);
      });
    });
  });
});

describe('NodeFileSystem.rename — parent-realpath cache invalidation soundness (DI)', () => {
  // `rename` clears the whole `parentRealpathCache` rather than narrowing to
  // `dirname(src)`/`dirname(dst)`: `src` can itself be a directory
  // (`worktree move`, `git mv` on a directory), so a cached entry keyed AT
  // `src`/`dst` or nested under either would go stale if only the two
  // dirnames were evicted. These tests pin that soundness call, not just
  // the raw "does `rename` invalidate something" behaviour already covered
  // by the parent-realpath LRU suite above.

  describe('Given cached parent-realpath entries for both rename endpoints` own directories', () => {
    describe('When rename fires', () => {
      it('Then both dirname(src) and dirname(dst) are evicted (re-realpathed on the next write)', async () => {
        // Arrange — seed the cache for `/root/a` (dirname(src)) and
        // `/root/b` (dirname(dst)) via an unrelated sibling write in each.
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        await sut.rm('/root/a/sibling');
        await sut.rm('/root/b/sibling');
        realpathSpy.mockClear();

        // Act
        await sut.rename('/root/a/x', '/root/b/y');
        await sut.rm('/root/a/another');
        await sut.rm('/root/b/another');

        // Assert — both dirs are re-realpathed after the rename: the cache
        // no longer serves the pre-rename entries.
        const aCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/a',
        );
        const bCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/b',
        );
        expect(aCalls.length).toBeGreaterThanOrEqual(1);
        expect(bCalls.length).toBeGreaterThanOrEqual(1);
      });
    });
  });

  describe('Given a cached parent-realpath entry NESTED under the rename source (a subtree move)', () => {
    describe('When rename fires', () => {
      it('Then the nested entry is also evicted, not left stale', async () => {
        // Arrange — `/root/olddir` is the rename source itself (e.g. a
        // `worktree move`); `/root/olddir/nested` was cached as a parent by
        // an earlier write two levels below the source. A `dirname(src)`
        // /`dirname(dst)`-only invalidation would miss this key entirely
        // (`dirname('/root/olddir/x') !== '/root/olddir'`), leaving it
        // stale after the whole subtree moved.
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        await sut.rm('/root/olddir/nested/leaf');
        realpathSpy.mockClear();

        // Act
        await sut.rename('/root/olddir', '/root/newdir');
        await sut.rm('/root/olddir/nested/leaf-again');

        // Assert — the nested entry is re-realpathed, proving it was
        // invalidated by the rename rather than served stale from cache.
        const nestedCalls = realpathSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === '/root/olddir/nested',
        );
        expect(nestedCalls.length).toBeGreaterThanOrEqual(1);
      });
    });
  });
});

describe('NodeFileSystem — write guard per-call containment post-check (DI)', () => {
  // Vehicle: `rm` — the write guard (`resolveWrite`) runs its containment
  // post-check unconditionally on every call, on the joined
  // `realParent`/basename leaf; no verdict is ever cached across calls, so a
  // parent whose realpath later escapes the root is always caught fresh,
  // never served stale.

  describe.each([
    {
      label: 'posix',
      policy: posixPolicy,
      rootDir: '/root',
      sibling: (n: string) => `/root/sub/${n}`,
    },
    {
      label: 'windows',
      policy: windowsPolicy,
      rootDir: 'C:\\Root',
      sibling: (n: string) => `C:\\Root\\sub\\${n}`,
    },
  ])('Given two rm calls under the same parent ($label)', ({ policy, rootDir, sibling }) => {
    describe('When the second fires', () => {
      it('Then the second rm normalises the leaf exactly once (one unconditional post-check, no pre-check)', async () => {
        // Arrange — spy on normalizeForCompare to count containment-check
        // work. `resolveWrite` has no separate pre-check: the ONLY normalise
        // call per rm is the post-check on the joined `real` path.
        const leafB = sibling('b');
        const normalizeSpy = vi.fn((p: string) => policy.normalizeForCompare(p));
        const spyPolicy = { ...policy, normalizeForCompare: normalizeSpy };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: spyPolicy, fsOps: fsOps });

        // Act
        await sut.rm(sibling('a'));
        normalizeSpy.mockClear();
        await sut.rm(leafB);

        // Assert
        const leafNormaliseCalls = normalizeSpy.mock.calls.filter(
          ([arg]: readonly unknown[]) => arg === leafB,
        );
        expect(leafNormaliseCalls.length).toBe(1);
      });
    });
  });

  describe.each([
    { label: 'posix', policy: posixPolicy, rootDir: '/root', parent: '/root/sub' },
    { label: 'windows', policy: windowsPolicy, rootDir: 'C:\\Root', parent: 'C:\\Root\\sub' },
  ])('Given an rm populated the parent-realpath cache ($label)', ({ policy, rootDir, parent }) => {
    describe('When rename then a same-parent rm fires', () => {
      it('Then the parent realpath is re-resolved (stale-serve would give the WRONG answer)', async () => {
        // Arrange — realpath(parent) starts contained, then AFTER rename
        // resolves to an escaping path. A stale-served cache entry would
        // still resolve to the contained parent; the correct, invalidated
        // behaviour re-resolves and throws.
        const outside = policy.sep === '/' ? '/outside' : 'C:\\Outside';
        let escaped = false;
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === rootDir) return rootDir;
            if (input === parent) return escaped ? outside : parent;
            return input;
          }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });
        const a = policy.join(parent, 'a');
        const renamedDst = policy.join(parent, 'renamed');
        const b = policy.join(parent, 'b');

        // Act
        await sut.rm(a);
        escaped = true;
        await sut.rename(a, renamedDst);
        let caught: unknown;
        try {
          await sut.rm(b);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });

    describe('When rmRecursive then a same-parent rm fires', () => {
      it('Then the parent realpath is re-resolved (stale-serve would give the WRONG answer)', async () => {
        // Arrange — same shape as rename, but invalidation goes through
        // rmRecursive's `.clear()`.
        const outside = policy.sep === '/' ? '/outside' : 'C:\\Outside';
        let escaped = false;
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === rootDir) return rootDir;
            if (input === parent) return escaped ? outside : parent;
            return input;
          }),
          lstat: vi
            .fn()
            .mockResolvedValue({ isDirectory: () => false, isSymbolicLink: () => false }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });
        const a = policy.join(parent, 'a');
        const b = policy.join(parent, 'b');

        // Act
        await sut.rm(a);
        escaped = true;
        await sut.rmRecursive(a);
        let caught: unknown;
        try {
          await sut.rm(b);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });

    describe('When rm (leaf) then a same-parent rm fires', () => {
      it('Then the parent realpath is NOT re-resolved (rm invalidates neither cache)', async () => {
        // Arrange — realpath(parent) would escape if re-resolved, but `rm`
        // must not trigger a re-resolution: the cached (contained) parent
        // realpath is still served and the second rm succeeds.
        const outside = policy.sep === '/' ? '/outside' : 'C:\\Outside';
        let afterRm = false;
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === rootDir) return rootDir;
            if (input === parent) return afterRm ? outside : parent;
            return input;
          }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });
        const a = policy.join(parent, 'a');
        const b = policy.join(parent, 'b');

        // Act
        await sut.rm(a);
        afterRm = true;
        await sut.rm(a);
        let caught: unknown;
        try {
          await sut.rm(b);
        } catch (err) {
          caught = err;
        }

        // Assert — no throw: rm did not invalidate the (still-valid,
        // cached-contained) parent realpath, so the second rm is served
        // from cache rather than re-resolving to the now-escaping realpath.
        expect(caught).toBeUndefined();
      });
    });
  });

  describe.each([
    { label: 'posix', policy: posixPolicy, rootDir: '/root', leaf: '/root/leaf.bin' },
    { label: 'windows', policy: windowsPolicy, rootDir: 'C:\\Root', leaf: 'C:\\Root\\leaf.bin' },
  ])(
    'Given a read whose leaf lexically stays inside the root ($label)',
    ({ policy, rootDir, leaf }) => {
      describe('When read fires twice', () => {
        it('Then EACH succeeds without realpathing the leaf (read-side containment is lexical, git parity)', async () => {
          // Arrange — the read arm no longer realpaths the leaf at all: only
          // the one-time root canonicalisation calls `realpath`. A mocked
          // escape via the leaf's OWN realpath (as the old 'read' mode's
          // post-check consulted) therefore has no bearing on the outcome.
          // This is documented here, not pinned by a call-count assertion:
          // `resolveRead` has no code path that ever calls `realpath(leaf)`,
          // so such an assertion could never fail and would not be a
          // regression signal — the two successful reads below are the
          // load-bearing observable.
          const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
          const fsOps = fakeFsOps({
            realpath: realpathSpy,
            readFile: vi.fn().mockResolvedValue(Buffer.from('x')),
          });
          const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });

          // Act
          const first = await sut.read(leaf);
          const second = await sut.read(leaf);

          // Assert
          expect(first).toEqual(new Uint8Array(Buffer.from('x')));
          expect(second).toEqual(new Uint8Array(Buffer.from('x')));
        });
      });
    },
  );

  describe.each([
    {
      label: 'posix',
      policy: posixPolicy,
      rootDir: '/root',
      parent: '/root/newdir',
      leaf: '/root/newdir/leaf.bin',
      outside: '/outside',
    },
    {
      label: 'windows',
      policy: windowsPolicy,
      rootDir: 'C:\\Root',
      parent: 'C:\\Root\\newdir',
      leaf: 'C:\\Root\\newdir\\leaf.bin',
      outside: 'C:\\Outside',
    },
  ])(
    'Given a creation target whose parent realpath escapes the root ($label)',
    ({ policy, rootDir, parent, leaf, outside }) => {
      describe('When write fires twice', () => {
        it('Then EACH throws PERMISSION_DENIED per entry (creation post-check untouched)', async () => {
          // Arrange
          const fsOps = fakeFsOps({
            realpath: vi.fn().mockImplementation(async (input: string) => {
              if (input === rootDir) return rootDir;
              if (input === parent) return outside;
              return input;
            }),
            lstat: vi.fn().mockRejectedValue(enoent()),
          });
          const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });

          // Act
          let firstCaught: unknown;
          try {
            await sut.write(leaf, new Uint8Array([1]));
          } catch (err) {
            firstCaught = err;
          }
          let secondCaught: unknown;
          try {
            await sut.write(leaf, new Uint8Array([2]));
          } catch (err) {
            secondCaught = err;
          }

          // Assert
          expect(firstCaught).toBeInstanceOf(TsgitError);
          expect((firstCaught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          expect(secondCaught).toBeInstanceOf(TsgitError);
          expect((secondCaught as TsgitError).data.code).toBe('PERMISSION_DENIED');
        });
      });
    },
  );
});

describe('NodeFileSystem — lstat exact-root leaf containment (DI)', () => {
  describe.each([
    {
      label: 'posix',
      policy: posixPolicy,
      linkRoot: '/link/repo',
      realParentDir: '/real',
      outside: '/outside',
    },
    {
      label: 'windows',
      policy: windowsPolicy,
      linkRoot: 'C:\\link\\repo',
      realParentDir: 'C:\\real',
      outside: 'C:\\outside',
    },
  ])(
    'Given rootDir is a symlink whose leaf resolves outside its own tree ($label)',
    ({ policy, linkRoot, realParentDir, outside }) => {
      describe('When lstat(rootDir) is called', () => {
        it('Then it is admitted (lexical `===` arm, not a deferred realpath post-check)', async () => {
          // Arrange — rootDir itself is the symlink (`realpath(rootDir)`
          // flips it to `outside`, so the canonical root IS `outside`).
          // `resolveRead` never realpaths the leaf: it admits `linkRoot`
          // because the RAW root prefix's `===` arm matches directly,
          // regardless of what `linkRoot`'s own realpath resolves to. The
          // dirname/`realParentDir` wiring below is dead for this call —
          // kept only so the mock shape stays parallel to the sibling
          // "normal rootDir" case.
          const dirnameOfRoot = policy.dirname(linkRoot);
          const realpathSpy = vi.fn().mockImplementation(async (input: string) => {
            if (input === linkRoot) return outside;
            if (input === dirnameOfRoot) return realParentDir;
            return input;
          });
          const fsOps = fakeFsOps({
            realpath: realpathSpy,
            lstat: vi.fn().mockResolvedValue({
              ctimeMs: BigInt(0),
              mtimeMs: BigInt(0),
              dev: BigInt(0),
              ino: BigInt(0),
              mode: BigInt(0o040755),
              uid: BigInt(0),
              gid: BigInt(0),
              size: BigInt(0),
              isFile: () => false,
              isDirectory: () => true,
              isSymbolicLink: () => false,
            }),
          });
          const sut = new NodeFileSystem(linkRoot, { pathPolicy: policy, fsOps: fsOps });

          // Act
          const stat = await sut.lstat(linkRoot);

          // Assert
          expect(stat.isDirectory).toBe(true);
        });
      });
    },
  );

  describe.each([
    { label: 'posix', policy: posixPolicy, rootDir: '/root' },
    { label: 'windows', policy: windowsPolicy, rootDir: 'C:\\Root' },
  ])('Given a normal rootDir with no symlinks ($label)', ({ policy, rootDir }) => {
    describe('When lstat(rootDir) is called', () => {
      it('Then it is admitted (no false-deny regression on the exact-root leaf)', async () => {
        // Arrange — realpath is identity for both rootDir and its dirname;
        // the exact-root leaf must still be admitted once the shortcut is
        // replaced by a deferred post-check.
        const fileStat = {
          ctimeMs: BigInt(0),
          mtimeMs: BigInt(0),
          dev: BigInt(0),
          ino: BigInt(0),
          mode: BigInt(0o040755),
          uid: BigInt(0),
          gid: BigInt(0),
          size: BigInt(0),
          isFile: () => false,
          isDirectory: () => true,
          isSymbolicLink: () => false,
        };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue(fileStat),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });

        // Act
        const result = await sut.lstat(rootDir);

        // Assert
        expect(result.isDirectory).toBe(true);
      });
    });
  });

  describe.each([
    { label: 'posix', policy: posixPolicy, rootDir: '/root' },
    { label: 'windows', policy: windowsPolicy, rootDir: 'C:\\Root' },
  ])('Given rm on the exact rootDir path ($label)', ({ policy, rootDir }) => {
    describe('When rm is called', () => {
      it('Then it is admitted (the joined parent-realpath + basename reconstructs rootDir, which the post-check`s `===` arm admits)', async () => {
        // Arrange — dirname(rootDir) is the root's own parent, which is
        // NOT itself contained; but `realpathForCreation` joins that
        // parent's realpath with rootDir's own basename, reconstructing
        // rootDir exactly, so the unconditional post-check admits it on
        // its own merits — no exact-root special case is needed.
        const realpath = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.rm(rootDir);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeUndefined();
        expect(fsOps.rm).toHaveBeenCalledWith(rootDir);
      });
    });
  });
});

describe('assertLeafSafeToWrite — non-ENOENT errno on leaf lstat (DI)', () => {
  describe('Given a well-formed target whose leaf lstat throws ENOTDIR (file used as directory)', () => {
    describe('When chmod is called', () => {
      it('Then throws NOT_A_DIRECTORY', async () => {
        // Arrange — `chmod` always runs the explicit leaf check (no portable
        // no-follow chmod exists), on every platform. `isCreationLeafSymlink`
        // must funnel a non-ENOENT leaf-lstat errno through `mapErrno`.
        const rootDir = '/root';
        const leaf = '/root/leaf.txt';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockRejectedValue(enotdir()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.chmod(leaf, 0o644);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('NOT_A_DIRECTORY');
      });
    });
  });
});

describe('NodeFileSystem — leaf no-follow composition (DI)', () => {
  const WRITE_CREATE_FLAGS =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
  const WRITE_EXCLUSIVE_FLAGS =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const APPEND_FLAGS =
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;

  describe('Given a contained target', () => {
    describe('When write is called', () => {
      it('Then fsOps.open receives O_NOFOLLOW composed into the creation flags', async () => {
        // Arrange
        const rootDir = '/root';
        const open = vi.fn().mockImplementation(async () => fakeWriteHandle());
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.write('/root/leaf.bin', new Uint8Array([1]));

        // Assert
        expect(open).toHaveBeenCalledWith('/root/leaf.bin', WRITE_CREATE_FLAGS, 0o666);
      });
    });

    describe('When writeUtf8 is called', () => {
      it('Then fsOps.writeFile receives the utf-8 encoding AND O_NOFOLLOW composed into the creation flags', async () => {
        // Arrange
        const rootDir = '/root';
        const writeFile = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          writeFile,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.writeUtf8('/root/leaf.txt', 'hello');

        // Assert
        expect(writeFile).toHaveBeenCalledWith('/root/leaf.txt', 'hello', {
          encoding: 'utf-8',
          flag: WRITE_CREATE_FLAGS,
        });
      });
    });

    describe('When writeExclusive is called', () => {
      it('Then fsOps.writeFile receives O_EXCL composed with O_NOFOLLOW', async () => {
        // Arrange
        const rootDir = '/root';
        const writeFile = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          writeFile,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.writeExclusive('/root/lock.bin', new Uint8Array([2]));

        // Assert
        expect(writeFile).toHaveBeenCalledWith('/root/lock.bin', new Uint8Array([2]), {
          flag: WRITE_EXCLUSIVE_FLAGS,
        });
      });
    });

    describe('When append is called', () => {
      it('Then fsOps.appendFile receives the bytes AND O_APPEND composed with O_NOFOLLOW', async () => {
        // Arrange
        const rootDir = '/root';
        const appendFile = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          appendFile,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.append('/root/log.txt', encode('entry\n'));

        // Assert
        expect(appendFile).toHaveBeenCalledWith('/root/log.txt', encode('entry\n'), {
          flag: APPEND_FLAGS,
        });
      });
    });

    describe('When openWithNoFollow(write) is called', () => {
      it('Then fsOps.open receives O_WRONLY composed with O_NOFOLLOW', async () => {
        // Arrange
        const rootDir = '/root';
        const handle = { close: vi.fn().mockResolvedValue(undefined) };
        const open = vi.fn().mockResolvedValue(handle);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const wrapped = await sut.openWithNoFollow('/root/leaf.bin', 'write');
        await wrapped.close();

        // Assert
        expect(open).toHaveBeenCalledWith(
          '/root/leaf.bin',
          fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
        );
      });
    });
  });

  describe('Given a contained target whose parent directory is missing', () => {
    describe('When append retries the append after creating the parent', () => {
      it('Then the retry carries the same bytes AND O_APPEND composed with O_NOFOLLOW', async () => {
        // Arrange — the retry opens its own descriptor rather than continuing
        // the first attempt, so it owes the same no-follow guarantee: a
        // symlink planted at the leaf between the ENOENT and the retry would
        // otherwise be followed straight out of the root.
        const rootDir = '/root';
        const appendFile = vi.fn().mockRejectedValueOnce(enoent()).mockResolvedValueOnce(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          appendFile,
          mkdir: vi.fn().mockResolvedValue(undefined),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.append('/root/logs/HEAD.log', encode('entry\n'));

        // Assert
        expect(appendFile).toHaveBeenCalledTimes(2);
        expect(appendFile).toHaveBeenNthCalledWith(2, '/root/logs/HEAD.log', encode('entry\n'), {
          flag: APPEND_FLAGS,
        });
      });
    });
  });

  describe('Given a POSIX policy', () => {
    describe('When write is called', () => {
      it('Then no pre-write lstat is issued (O_NOFOLLOW alone guards the leaf)', async () => {
        // Arrange
        const rootDir = '/root';
        const lstat = vi.fn().mockRejectedValue(enoent());
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.write('/root/leaf.bin', new Uint8Array([1]));

        // Assert
        expect(lstat).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a hypothetical case-insensitive POSIX policy (caseInsensitive=true, honoursNoFollow=true)', () => {
    describe('When write is called', () => {
      it('Then no pre-write lstat is issued — the write guard keys off honoursNoFollow, not caseInsensitive', async () => {
        // Arrange — pins the exact latent break the capability split
        // prevents: before it, `assertWritableLeaf` ran the extra pre-write
        // lstat whenever `caseInsensitive` was true, regardless of whether
        // the platform's `open(2)` actually honours `O_NOFOLLOW`. A policy
        // that is case-insensitive yet still honours `O_NOFOLLOW` (this
        // one) must rely on the syscall flag alone, exactly like posixPolicy.
        const rootDir = '/root';
        const lstat = vi.fn().mockRejectedValue(enoent());
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
        });
        const caseInsensitivePosixPolicy = { ...posixPolicy, caseInsensitive: true };
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: caseInsensitivePosixPolicy,
          fsOps: fsOps,
        });

        // Act
        await sut.write('/root/leaf.bin', new Uint8Array([1]));

        // Assert
        expect(lstat).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a POSIX policy and a symlink leaf', () => {
    describe('When writeExclusive is called', () => {
      it('Then FILE_EXISTS surfaces from O_EXCL alone — no lstat guard needed', async () => {
        // Arrange — honoursNoFollow is true on POSIX, so O_EXCL itself
        // reports EEXIST for a symlink leaf; the new exclusive-create
        // guard must not add a redundant lstat on a platform whose own
        // EEXIST already answers correctly. This is a RED-but-passing
        // pin: it holds today (POSIX already skips the guard) and stays
        // the mutant killer for the new `honoursNoFollow` early return.
        const rootDir = '/root';
        const writeFile = vi.fn().mockRejectedValue(eexist());
        const lstat = vi.fn().mockResolvedValue({ isSymbolicLink: () => true });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          writeFile,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('/root/link.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'FILE_EXISTS');
        expect(lstat).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a Windows policy and a symlink leaf', () => {
    describe('When write is called', () => {
      it('Then the pre-write lstat refuses it with PERMISSION_DENIED before any write', async () => {
        // Arrange — O_NOFOLLOW is silently ignored by the Win32 API, so the
        // explicit pre-write lstat is the only defence there.
        const rootDir = 'C:\\Root';
        const open = vi.fn().mockImplementation(async () => fakeWriteHandle());
        const lstat = vi.fn().mockResolvedValue({ isSymbolicLink: () => true });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          open,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.write('C:\\Root\\link.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
        expect(lstat).toHaveBeenCalledWith('C:\\Root\\link.bin');
        expect(open).not.toHaveBeenCalled();
      });
    });

    describe('When write is called on a non-symlink leaf', () => {
      it('Then the pre-write lstat runs and the write proceeds', async () => {
        // Arrange
        const rootDir = 'C:\\Root';
        const open = vi.fn().mockImplementation(async () => fakeWriteHandle());
        const lstat = vi.fn().mockResolvedValue({ isSymbolicLink: () => false });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          open,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        await sut.write('C:\\Root\\leaf.bin', new Uint8Array([1]));

        // Assert
        expect(lstat).toHaveBeenCalledWith('C:\\Root\\leaf.bin');
        expect(open).toHaveBeenCalledTimes(1);
      });
    });

    describe('When writeExclusive is called', () => {
      it('Then it refuses with FILE_EXISTS before any write', async () => {
        // Arrange — O_NOFOLLOW is ignored by Win32, so the pre-open lstat
        // is the only guard; on a dangling link the raw O_CREAT|O_EXCL
        // open would follow it and create the target, so the verdict
        // must be FILE_EXISTS rather than the platform's own answer.
        const rootDir = 'C:\\Root';
        const writeFile = vi.fn().mockResolvedValue(undefined);
        const lstat = vi.fn().mockResolvedValue({ isSymbolicLink: () => true });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          writeFile,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('C:\\Root\\link.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = dataFor(caught, 'FILE_EXISTS');
        expect(data.path).toBe('C:\\Root\\link.bin');
        expect(writeFile).not.toHaveBeenCalled();
      });
    });

    describe('When writeExclusive is called on a non-symlink leaf', () => {
      it('Then the pre-write lstat runs and the exclusive write proceeds', async () => {
        // Arrange
        const rootDir = 'C:\\Root';
        const writeFile = vi.fn().mockResolvedValue(undefined);
        const lstat = vi.fn().mockResolvedValue({ isSymbolicLink: () => false });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          writeFile,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        await sut.writeExclusive('C:\\Root\\lock.bin', new Uint8Array([2]));

        // Assert
        expect(lstat).toHaveBeenCalledWith('C:\\Root\\lock.bin');
        expect(writeFile).toHaveBeenCalledWith('C:\\Root\\lock.bin', new Uint8Array([2]), {
          flag: WRITE_EXCLUSIVE_FLAGS,
        });
      });
    });
  });
});

describe('NodeFileSystem.append — attempt-first, mkdir only on ENOENT (DI)', () => {
  describe('Given the parent directory already exists', () => {
    describe('When append is called', () => {
      it('Then the append succeeds and mkdir is never called', async () => {
        // Arrange
        const rootDir = '/root';
        const appendFile = vi.fn().mockResolvedValue(undefined);
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          appendFile,
          mkdir,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.append('/root/logs/HEAD.log', encode('entry\n'));

        // Assert
        expect(appendFile).toHaveBeenCalledTimes(1);
        expect(mkdir).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given the parent directory is missing (first append throws ENOENT)', () => {
    describe('When append is called', () => {
      it('Then it retries in order: appendFile, mkdir, appendFile', async () => {
        // Arrange — the retry-count/order mutant kill: a plain call-count
        // assertion alone would not distinguish "mkdir first" from
        // "append first, mkdir on ENOENT" — the shared `calls` array pins
        // the ORDER across both fakes.
        const rootDir = '/root';
        const calls: string[] = [];
        const appendFile = vi
          .fn()
          .mockImplementationOnce(() => {
            calls.push('appendFile');
            return Promise.reject(enoent());
          })
          .mockImplementationOnce(() => {
            calls.push('appendFile');
            return Promise.resolve(undefined);
          });
        const mkdir = vi.fn().mockImplementation(() => {
          calls.push('mkdir');
          return Promise.resolve(undefined);
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          appendFile,
          mkdir,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.append('/root/logs/HEAD.log', encode('entry\n'));

        // Assert
        expect(calls).toEqual(['appendFile', 'mkdir', 'appendFile']);
      });
    });
  });

  describe('Given a non-ENOENT failure on the first append (EACCES)', () => {
    describe('When append is called', () => {
      it('Then PERMISSION_DENIED propagates and mkdir is never called', async () => {
        // Arrange — the errno-filter mutant kill: only ENOENT may trigger
        // the mkdir-and-retry fallback.
        const rootDir = '/root';
        const appendFile = vi.fn().mockRejectedValue(eacces());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          appendFile,
          mkdir,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.append('/root/logs/HEAD.log', encode('entry\n'));
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'PERMISSION_DENIED');
        expect(mkdir).not.toHaveBeenCalled();
        expect(appendFile).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a second ENOENT persists after mkdir (a real fault, not a transient race)', () => {
    describe('When append is called', () => {
      it('Then FILE_NOT_FOUND propagates instead of looping', async () => {
        // Arrange — the retry-count mutant kill: exactly one retry, never a
        // loop. mkdir resolving yet the second append still ENOENT is a
        // real fault (e.g. the directory was removed again concurrently)
        // that must surface, not be swallowed by another mkdir attempt.
        const rootDir = '/root';
        const appendFile = vi.fn().mockRejectedValue(enoent());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          appendFile,
          mkdir,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.append('/root/logs/HEAD.log', encode('entry\n'));
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'FILE_NOT_FOUND');
        expect(appendFile).toHaveBeenCalledTimes(2);
        expect(mkdir).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('NodeFileSystem.readlink + chmod + symlink (DI)', () => {
  describe('Given a contained symlink', () => {
    describe('When readlink is called', () => {
      it('Then returns the target path from fsOps.readlink', async () => {
        // Arrange
        const rootDir = '/root';
        const link = '/root/link.txt';
        const target = '/root/target.txt';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readlink: vi.fn().mockResolvedValue(target),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.readlink(link);

        // Assert
        expect(result).toBe(target);
      });
    });
  });

  describe('Given a contained file', () => {
    describe('When chmod is called', () => {
      it('Then fsOps.chmod is invoked with the right args', async () => {
        // Arrange
        const rootDir = '/root';
        const path = '/root/perm.bin';
        const realpath = vi.fn().mockImplementation(async (input: string) => input);
        const chmod = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({ realpath, chmod });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.chmod(path, 0o600);

        // Assert
        expect(chmod).toHaveBeenCalledWith(path, 0o600);
      });
    });
  });

  describe('Given a contained creation path', () => {
    describe('When symlink is called', () => {
      it('Then fsOps.mkdir(dirname) + fsOps.symlink(target, path) are invoked', async () => {
        // Arrange
        const rootDir = '/root';
        const target = '/root/target.txt';
        const link = '/root/sub/link.txt';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return rootDir;
          throw enoent();
        });
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const symlink = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath,
          mkdir,
          symlink,
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.symlink(target, link);

        // Assert
        expect(mkdir).toHaveBeenCalledWith('/root/sub', { recursive: true });
        expect(symlink).toHaveBeenCalledWith(target, link);
      });
    });
  });

  describe('Given an absolute symlink target outside rootDir', () => {
    describe('When symlink is called', () => {
      it('Then fsOps.symlink is invoked with the target unchanged (no containment check on targets)', async () => {
        // Arrange — a symlink's target is opaque bytes, written verbatim,
        // like git: the target itself is never validated against the root
        // set, so an absolute target outside rootDir is passed through.
        const rootDir = '/root';
        const link = '/root/exfil-link';
        const symlinkOp = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          symlink: symlinkOp,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.symlink('/etc/passwd', link);

        // Assert
        expect(symlinkOp).toHaveBeenCalledWith('/etc/passwd', link);
      });
    });
  });

  describe('Given an absolute target with `..` that resolves OUTSIDE rootDir', () => {
    describe('When symlink runs', () => {
      it('Then fsOps.symlink is invoked with the target unchanged, `..` uncollapsed', async () => {
        // Arrange — targets are never resolved or compared against the root
        // set, so an embedded `..` is passed straight through too.
        const rootDir = '/root';
        const link = '/root/escape-link';
        const symlinkOp = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          symlink: symlinkOp,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.symlink('/root/sub/../../escape', link);

        // Assert
        expect(symlinkOp).toHaveBeenCalledWith('/root/sub/../../escape', link);
      });
    });
  });

  describe('Given a relative symlink target (even one containing ..)', () => {
    describe('When symlink is called', () => {
      it('Then fsOps.symlink is invoked unchanged', async () => {
        // Arrange — a relative target is passed through exactly like an
        // absolute one: no target is ever validated at create time.
        // Resolution happens at the OS level, whenever something follows
        // the link.
        const rootDir = '/root';
        const link = '/root/relative-link';
        const symlinkOp = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          mkdir: vi.fn().mockResolvedValue(undefined),
          symlink: symlinkOp,
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.symlink('../sibling.txt', link);

        // Assert
        expect(symlinkOp).toHaveBeenCalledWith('../sibling.txt', link);
      });
    });
  });
});

describe('NodeFileSystem.openWithNoFollow — handle wrapper semantics (DI)', () => {
  const makeHandleFake = () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const read = vi.fn().mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
    const statHandle = vi.fn().mockResolvedValue({
      ctimeMs: BigInt(1),
      mtimeMs: BigInt(2),
      dev: BigInt(3),
      ino: BigInt(4),
      mode: BigInt(0o100644),
      uid: BigInt(0),
      gid: BigInt(0),
      size: BigInt(0),
      ctimeNs: BigInt(11),
      mtimeNs: BigInt(22),
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    });
    return { handle: { close, read, stat: statHandle }, close, read, statHandle };
  };

  describe('Given a wrapped FileHandle', () => {
    describe('When close is called twice', () => {
      it('Then the underlying close runs exactly once (closed-flag idempotency)', async () => {
        // Arrange
        const rootDir = '/root';
        const { handle, close } = makeHandleFake();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const wrapped = await sut.openWithNoFollow('/root/file.bin', 'read');
        await wrapped.close();
        await wrapped.close();

        // Assert — kills BooleanLiteral / ConditionalExpression / BlockStatement
        // mutants on the `closed` guard in wrapNodeHandle.close (lines 176, 187,
        // 188 of node-file-system.ts).
        expect(close).toHaveBeenCalledTimes(1);
      });
    });
    describe('When stat is called', () => {
      it('Then the underlying call uses { bigint: true } and the ns fields survive', async () => {
        // Arrange
        const rootDir = '/root';
        const { handle, statHandle } = makeHandleFake();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const wrapped = await sut.openWithNoFollow('/root/file.bin', 'read');

        // Act
        const stat = await wrapped.stat();
        await wrapped.close();

        // Assert — kills ObjectLiteral / BooleanLiteral mutants on
        // `{ bigint: true }` (line 185). If the flag is dropped, ctimeNs is
        // not populated; if it flips to false, the underlying fake is no
        // longer called with the expected shape.
        expect(statHandle).toHaveBeenCalledWith({ bigint: true });
        expect(stat.ctimeNs).toBe(BigInt(11));
        expect(stat.mtimeNs).toBe(BigInt(22));
      });
    });
  });
});

describe('NodeFileSystem — TsgitError rethrow defence (DI)', () => {
  describe('Given `exists` and a stat that synthesises a TsgitError', () => {
    describe('When exists is called', () => {
      it('Then exists rethrows it unchanged (no re-wrap via mapErrno)', async () => {
        // Arrange — `exists` probes existence via `fsOps.stat`, not
        // `fsOps.realpath` (which now runs only once, for root
        // canonicalisation). A TsgitError has no own `code` — `isErrnoException`
        // is false for it — so exists's catch falls through both errno
        // branches to the final defensive `throw err`. A mutant that widened
        // either errno branch to swallow it would re-wrap or drop the
        // instance instead of rethrowing it unchanged.
        const rootDir = '/root';
        const sentinel = new TsgitError({ code: 'OPERATION_ABORTED' });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: vi.fn().mockRejectedValue(sentinel),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.exists('/root/probe.txt');
        } catch (err) {
          caught = err;
        }

        // Assert — same instance round-trips back (defensive branch fired).
        expect(caught).toBe(sentinel);
      });
    });
    describe('When chmod is called', () => {
      it('Then resolveWrite rethrows it unchanged', async () => {
        // Arrange — same logic for the write guard's (`resolveWrite`) catch
        // block. `chmod` always resolves through it, on every platform.
        const rootDir = '/root';
        const sentinel = new TsgitError({ code: 'OPERATION_ABORTED' });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === rootDir) return rootDir;
            throw sentinel;
          }),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.chmod('/root/sub/probe.txt', 0o644);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(sentinel);
      });
    });
  });
});

describe('NodeFileSystem.rmRecursive — option-shape pin (DI)', () => {
  const fileStat = {
    ctimeMs: BigInt(0),
    mtimeMs: BigInt(0),
    dev: BigInt(0),
    ino: BigInt(0),
    mode: BigInt(0o100644),
    uid: BigInt(0),
    gid: BigInt(0),
    size: BigInt(0),
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };

  describe('Given rmRecursive on a single regular file', () => {
    describe('When the leaf is removed', () => {
      it('Then `fs.rm` is called with `{ force: true }` (TOCTOU mid-walk tolerance)', async () => {
        // Arrange — pins the `{ force: true }` option on rmRecursive's leaf
        // removal (node-file-system.ts:482). The flag matters because Node's
        // `fs.rm` would otherwise throw ENOENT on a mid-walk TOCTOU delete;
        // the option-shape assertion catches BooleanLiteral/ObjectLiteral
        // mutants that strip or flip the flag.
        const rootDir = '/root';
        const target = '/root/file.txt';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue(fileStat),
          rm: vi.fn().mockResolvedValue(undefined),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rmRecursive(target);

        // Assert — Node's fs.rm receives the exact option object the source
        // emits. A mutant that strips the `force` key, or flips it to false,
        // would fail this match.
        expect(fsOps.rm).toHaveBeenCalledWith(target, { force: true });
      });
    });
  });

  describe('Given rmRecursive existence probe', () => {
    describe('When the leaf is verified', () => {
      it('Then the inner probe calls `fsOps.lstat` directly, not the public `lstat` wrapper', async () => {
        // Arrange — pins: the existence probe calls
        // `runFs(() => this.fsOps.lstat(real), path)` directly rather than
        // re-entering the public `this.lstat(real)` wrapper.
        //
        // NOTE (retired oracle): this test used to count `realpath(rootDir)`
        // calls, on the theory that re-entering `this.lstat` would re-run
        // the write guard and add a round-trip. That stopped being true once
        // `lstat` (a read surface) was moved onto `resolveRead` — a
        // synchronous, syscall-free containment check — so a regression back
        // to `this.lstat(real)` would add ZERO extra `realpath` calls and the
        // old assertion could never fail again. The observable that still
        // moves is `fsOps.lstat`'s own call shape: the public `lstat`
        // wrapper always passes a second `{ bigint: true }` argument (for
        // `mapStat`); the direct probe never does. A regression back to
        // `this.lstat(real)` shows up here as a 3rd call carrying that
        // second argument (the existence probe PLUS `removeTree`'s own
        // unconditional leaf `lstat` normally total exactly 2 bare calls).
        const rootDir = '/root';
        const target = '/root/file.txt';
        const lstatSpy = vi.fn().mockResolvedValue(fileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: lstatSpy,
          rm: vi.fn().mockResolvedValue(undefined),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        await sut.rmRecursive(target);

        // Assert
        expect(lstatSpy.mock.calls).toEqual([[target], [target]]);
      });
    });
  });
});

describe('mapConcurrent — empty-input short-circuit (DI)', () => {
  describe('Given an empty input and a negative limit', () => {
    describe('When mapped', () => {
      it('Then it resolves without throwing (short-circuit fires before Math.min/Array.from)', async () => {
        // Arrange — a negative limit would make `Array.from({ length:
        // Math.min(limit, 0) })` throw RangeError. The empty-input guard
        // returns BEFORE that line, so the call must resolve cleanly. A
        // mutant that drops the guard (ConditionalExpression → false) reaches
        // `Array.from` and throws.
        const fn = vi.fn(async () => undefined);

        // Act
        let caught: unknown;
        try {
          await mapConcurrent([], -1, fn);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeUndefined();
        expect(fn).not.toHaveBeenCalled();
      });
    });
  });
});

describe('realpathNearestExisting — root extraction and walk (DI)', () => {
  describe('Given a leaf that does not exist', () => {
    describe('When resolving', () => {
      it('Then it walks up to the nearest existing ancestor (rootOf must yield the prefix, not the whole path)', async () => {
        // Arrange — `realpath` succeeds only for `/root/exists`; the leaf
        // ENOENTs. A mutant replacing `policy.rootOf(absolute)` with
        // `absolute` makes `root` the whole path, `tail` empty, and skips the
        // walk entirely — calling `realpath('/root/exists/missing')` (ENOENT)
        // then `realpath('/root/exists/missing')` again and throwing.
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === '/root/exists') return '/root/exists';
          throw enoent();
        });
        const fsOps = fakeFsOps({ realpath });

        // Act
        const result = await realpathNearestExisting('/root/exists/missing', posixPolicy, fsOps);

        // Assert — walk landed on `/root/exists` and re-joined the tail.
        expect(result).toBe('/root/exists/missing');
      });
    });
  });

  describe('Given a path with a doubled separator', () => {
    describe('When resolving', () => {
      it('Then empty segments are filtered out (no spurious double-separator candidate)', async () => {
        // Arrange — `realpath` is identity for any input. With `.filter(Boolean)`
        // the segments of `/root//a` are `['root','a']`, so the first candidate
        // is `/root/a` and the resolved result is `/root/a`. A mutant dropping
        // `.filter(Boolean)` keeps the empty segment, making the first candidate
        // `/root//a`, which `realpath` (identity) accepts → result `/root//a`.
        const realpath = vi.fn().mockImplementation(async (input: string) => input);
        const fsOps = fakeFsOps({ realpath });

        // Act
        const result = await realpathNearestExisting('/root//a', posixPolicy, fsOps);

        // Assert
        expect(result).toBe('/root/a');
      });
    });
  });

  describe('Given every segment and the root all ENOENT', () => {
    describe('When resolving', () => {
      it('Then realpath(root) is invoked exactly once (loop bound must stop at i > 0)', async () => {
        // Arrange — nothing resolves. With the `i > 0` bound the loop never
        // probes the root, so `realpath('/')` fires once at the post-loop
        // anchor. A mutant relaxing the bound to `i >= 0` adds an in-loop
        // `i === 0` iteration that calls `realpath('/')` too — two calls.
        const realpath = vi.fn().mockRejectedValue(enoent());
        const fsOps = fakeFsOps({ realpath });

        // Act
        let caught: unknown;
        try {
          await realpathNearestExisting('/missing', posixPolicy, fsOps);
        } catch (err) {
          caught = err;
        }

        // Assert — propagates ENOENT and probed the root exactly once.
        expect(caught).toBeInstanceOf(Error);
        expect((caught as NodeJS.ErrnoException).code).toBe('ENOENT');
        const rootCalls = realpath.mock.calls.filter(([arg]: readonly unknown[]) => arg === '/');
        expect(rootCalls.length).toBe(1);
      });
    });
  });

  describe('Given a deep realpath rejecting with a non-ENOENT errno while an ancestor resolves', () => {
    describe('When resolving', () => {
      it('Then the errno propagates (catch must not swallow it)', async () => {
        // Arrange — `realpath('/root/a/b')` rejects EACCES; `/root` resolves.
        // The catch only `continue`s on ENOENT, so EACCES must propagate.
        // Mutants that empty the catch block (BlockStatement → {}) or force
        // the guard true (ConditionalExpression → true) would swallow EACCES,
        // continue the walk to `/root`, and return successfully instead.
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === '/root') return '/root';
          if (input === '/root/a/b') throw eacces();
          throw enoent();
        });
        const fsOps = fakeFsOps({ realpath });

        // Act
        let caught: unknown;
        try {
          await realpathNearestExisting('/root/a/b', posixPolicy, fsOps);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(Error);
        expect((caught as NodeJS.ErrnoException).code).toBe('EACCES');
      });
    });
  });

  describe('Given a deep realpath rejecting with a non-errno value while an ancestor resolves', () => {
    describe('When resolving', () => {
      it('Then the value propagates (guard must require ENOENT, not just any errno)', async () => {
        // Arrange — `realpath('/root/a/b')` rejects with a plain string;
        // `/root` resolves. `isErrnoException` is false for a string, so the
        // catch must rethrow it. A mutant forcing the whole guard true
        // (ConditionalExpression → true at the `&&` root) would `continue`
        // and resolve against `/root` instead of propagating the string.
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === '/root') return '/root';
          if (input === '/root/a/b') throw 'not-an-error';
          throw enoent();
        });
        const fsOps = fakeFsOps({ realpath });

        // Act
        let caught: unknown;
        try {
          await realpathNearestExisting('/root/a/b', posixPolicy, fsOps);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe('not-an-error');
      });
    });
  });
});

describe('NodeFileSystem.openWithNoFollow — handle.read position (DI)', () => {
  describe('Given a wrapped FileHandle', () => {
    describe('When read is called with an explicit non-zero position', () => {
      it('Then the underlying read receives that position (not coerced to null)', async () => {
        // Arrange — `wrapNodeHandle.read` forwards `position ?? null`. A
        // mutant turning `??` into `&&` would compute `5 && null === null`,
        // dropping the caller's position. Pin the exact 4th argument.
        const rootDir = '/root';
        const readSpy = vi.fn().mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
        const handle = { read: readSpy, close: vi.fn().mockResolvedValue(undefined) };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const wrapped = await sut.openWithNoFollow('/root/file.bin', 'read');
        const buffer = new Uint8Array(8);

        // Act
        await wrapped.read(buffer, 0, 8, 5);
        await wrapped.close();

        // Assert
        expect(readSpy).toHaveBeenCalledWith(buffer, 0, 8, 5);
      });
    });
    describe('When read is called without a position', () => {
      it('Then the underlying read receives null (?? default)', async () => {
        // Arrange — companion to the test above: the omitted-position arm.
        const rootDir = '/root';
        const readSpy = vi.fn().mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
        const handle = { read: readSpy, close: vi.fn().mockResolvedValue(undefined) };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const wrapped = await sut.openWithNoFollow('/root/file.bin', 'read');
        const buffer = new Uint8Array(8);

        // Act
        await wrapped.read(buffer, 0, 8);
        await wrapped.close();

        // Assert
        expect(readSpy).toHaveBeenCalledWith(buffer, 0, 8, null);
      });
    });
  });
});

describe('NodeFileSystem.openWithNoFollow — held-handle read stays inside the sync gate (DI)', () => {
  const rootDir = '/root';
  const target = '/root/file.bin';
  const FD = 13;

  describe('Given a held handle opened under the sync fast path', () => {
    describe('When read length exceeds the sync gate', () => {
      it('Then it falls back to the async handle read, never calling readSync', async () => {
        // Arrange — over-the-gate length must route to the held handle's
        // OWN async `read`, not `syncIo.ops.readSync`, however large.
        const readSync = vi.fn();
        const asyncRead = vi.fn().mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue({ fd: FD, read: asyncRead, close: vi.fn() }),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'read');
        const overGate = syncIo.maxSyncReadBytes + 1;
        const buffer = new Uint8Array(overGate);

        // Act
        await wrapped.read(buffer, 0, overGate);

        // Assert
        expect(readSync).not.toHaveBeenCalled();
        expect(asyncRead).toHaveBeenCalledWith(buffer, 0, overGate, null);
      });
    });

    describe('When read length is exactly at the sync gate', () => {
      it('Then it takes the sync arm, calling readSync', async () => {
        // Arrange
        const readSync = vi.fn().mockReturnValue(4);
        const asyncRead = vi.fn().mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue({ fd: FD, read: asyncRead, close: vi.fn() }),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'read');
        const atGate = syncIo.maxSyncReadBytes;
        const buffer = new Uint8Array(atGate);

        // Act
        const bytesRead = await wrapped.read(buffer, 0, atGate);

        // Assert
        expect(bytesRead).toBe(4);
        expect(readSync).toHaveBeenCalledWith(FD, buffer, 0, atGate, null);
        expect(asyncRead).not.toHaveBeenCalled();
      });
    });
  });
});

describe('NodeFileSystem.readSlice — handle close on success (DI)', () => {
  describe('Given a successful readSlice', () => {
    describe('When it returns', () => {
      it('Then the underlying FileHandle is closed (finally block is load-bearing)', async () => {
        // Arrange — `readSlice` opens a handle and must close it in its
        // `finally` block. A mutant emptying that block (BlockStatement → {})
        // leaks the descriptor. Inject a fake handle and assert `close` ran.
        const rootDir = '/root';
        const payload = Buffer.from([1, 2, 3, 4]);
        const closeSpy = vi.fn().mockResolvedValue(undefined);
        const handle = {
          read: vi.fn().mockImplementation(async (buf: Buffer) => {
            payload.copy(buf);
            return { bytesRead: payload.length, buffer: buf };
          }),
          close: closeSpy,
        };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const slice = await sut.readSlice('/root/file.bin', 0, 4);

        // Assert
        expect(slice).toEqual(new Uint8Array([1, 2, 3, 4]));
        expect(closeSpy).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('NodeFileSystem.readSlice — exact-size unsafe allocation (DI)', () => {
  describe('Given a readSlice call', () => {
    describe('When it runs', () => {
      it('Then it allocates via Buffer.allocUnsafe(length), not the zero-filling Buffer.alloc', async () => {
        // Arrange — the pack delta-chain hot path pays for zero-filling a
        // buffer that `handle.read` immediately overwrites; a mutant reverting
        // to the zero-filling `Buffer.alloc` must be caught here.
        const rootDir = '/root';
        const payload = Buffer.from([1, 2, 3, 4]);
        const handle = {
          read: vi.fn().mockImplementation(async (buf: Buffer) => {
            payload.copy(buf);
            return { bytesRead: payload.length, buffer: buf };
          }),
          close: vi.fn().mockResolvedValue(undefined),
        };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });
        const allocUnsafeSpy = vi.spyOn(Buffer, 'allocUnsafe');
        const allocSpy = vi.spyOn(Buffer, 'alloc');

        try {
          // Act
          await sut.readSlice('/root/file.bin', 0, 4);

          // Assert
          expect(allocUnsafeSpy).toHaveBeenCalledWith(4);
          expect(allocSpy).not.toHaveBeenCalled();
        } finally {
          allocUnsafeSpy.mockRestore();
          allocSpy.mockRestore();
        }
      });
    });
  });
});

describe('NodeFileSystem.readSlice — short read at EOF (DI)', () => {
  describe('Given a read that returns fewer bytes than requested', () => {
    describe('When readSlice runs', () => {
      it('Then the result is exactly bytesRead long with no trailing zero padding', async () => {
        // Arrange — request 8 bytes but the handle only has 3 available.
        // `Buffer.allocUnsafe` does not zero-fill, so forgetting to trim the
        // view to `bytesRead` (instead of the requested `length`) would leak
        // whatever garbage bytes were already in that memory.
        const rootDir = '/root';
        const payload = Buffer.from([9, 9, 9]);
        const handle = {
          read: vi.fn().mockImplementation(async (buf: Buffer) => {
            payload.copy(buf);
            return { bytesRead: payload.length, buffer: buf };
          }),
          close: vi.fn().mockResolvedValue(undefined),
        };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.readSlice('/root/file.bin', 0, 8);

        // Assert
        expect(result).toEqual(new Uint8Array([9, 9, 9]));
      });
    });
  });
});

describe('NodeFileSystem.symlink — absolute-target containment OR (DI)', () => {
  describe('Given an absolute target inside the canonical root but outside the raw root', () => {
    describe('When symlink runs', () => {
      it('Then it succeeds (raw operand alone must not refuse)', async () => {
        // Arrange — 8.3 short/long-name skew: the raw rootDir is the short
        // form, its realpath is the long form. A target spelled in the long
        // (canonical) form is contained by the canonical root but NOT the raw
        // root. With the `&&` guard the symlink is created. A mutant flipping
        // `&&` to `||` would refuse because the raw-root operand fails.
        const shortRoot = 'C:\\Users\\RUNNER~1\\tsgit';
        const longRoot = 'C:\\Users\\runneradmin\\tsgit';
        const longTarget = 'C:\\Users\\runneradmin\\tsgit\\target';
        const link = 'C:\\Users\\RUNNER~1\\tsgit\\link';
        const symlinkOp = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            if (input === longTarget) return longTarget;
            throw enoent();
          }),
          symlink: symlinkOp,
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.symlink(longTarget, link);
        } catch (err) {
          caught = err;
        }

        // Assert — the symlink op ran with the (unmodified) absolute target.
        expect(caught).toBeUndefined();
        expect(symlinkOp).toHaveBeenCalledTimes(1);
        expect(symlinkOp.mock.calls[0]?.[0]).toBe(longTarget);
      });
    });
  });

  describe('Given an absolute target inside the raw root but outside the canonical root', () => {
    describe('When symlink runs', () => {
      it('Then it succeeds (canonical operand alone must not refuse)', async () => {
        // Arrange — symmetric to the test above. The target is spelled in the
        // short (raw) form: contained by the raw root, NOT the canonical root.
        // A mutant flipping `&&` to `||` refuses because the canonical operand
        // fails.
        const shortRoot = 'C:\\Users\\RUNNER~1\\tsgit';
        const longRoot = 'C:\\Users\\runneradmin\\tsgit';
        const shortTarget = 'C:\\Users\\RUNNER~1\\tsgit\\target';
        const link = 'C:\\Users\\RUNNER~1\\tsgit\\link';
        const symlinkOp = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === shortRoot) return longRoot;
            if (input === shortTarget) return shortTarget;
            throw enoent();
          }),
          symlink: symlinkOp,
        });
        const sut = new NodeFileSystem(shortRoot, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.symlink(shortTarget, link);
        } catch (err) {
          caught = err;
        }

        // Assert — the symlink op ran with the (unmodified) absolute target.
        expect(caught).toBeUndefined();
        expect(symlinkOp).toHaveBeenCalledTimes(1);
        expect(symlinkOp.mock.calls[0]?.[0]).toBe(shortTarget);
      });
    });
  });
});

describe('NodeFileSystem.openWithNoFollow — UNSUPPORTED_OPERATION rewrap (DI)', () => {
  describe('Given a Windows regular file whose open rejects with an unknown errno', () => {
    describe('When openWithNoFollow runs', () => {
      it('Then the discriminator rewraps UNSUPPORTED_OPERATION to PERMISSION_DENIED', async () => {
        // Arrange — an unknown errno hits `mapErrno`'s default arm →
        // UNSUPPORTED_OPERATION. `isWindowsSymlinkRefusal` returns true for
        // that code, so the catch block rewraps it to PERMISSION_DENIED. A
        // mutant that skips the rewrap (ConditionalExpression → false) or
        // empties the block (BlockStatement → {}) surfaces UNSUPPORTED_OPERATION.
        const eunknown = (): NodeJS.ErrnoException =>
          Object.assign(new Error('unknown errno'), { code: 'EWHATEVER' });
        const root = 'C:\\canonical\\win-unknown';
        const file = 'C:\\canonical\\win-unknown\\leaf';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockRejectedValue(eunknown()),
        });
        const sut = new NodeFileSystem(root, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.openWithNoFollow(file, 'read');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });
});

describe('NodeFileSystem.realpathForCreation — non-ENOENT parent error (DI)', () => {
  describe('Given the direct parent realpath rejects ENOTDIR while the leaf realpath resolves', () => {
    describe('When write runs', () => {
      it('Then NOT_A_DIRECTORY is thrown (non-ENOENT must not trigger the walk-up)', async () => {
        // Arrange — `realpath` resolves the leaf and rootDir but rejects the
        // parent with ENOTDIR. The cache-miss path's catch must rethrow any
        // non-ENOENT error. A mutant forcing the guard true (whole condition
        // or just the `code === 'ENOENT'` operand) would instead run the
        // walk-up `realpathNearestExisting`, which resolves the leaf directly
        // and lets the write succeed.
        const rootDir = '/root';
        const parent = '/root/sub';
        const leaf = '/root/sub/leaf.bin';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => {
            if (input === rootDir) return rootDir;
            if (input === leaf) return leaf;
            if (input === parent) throw enotdir();
            throw enoent();
          }),
          lstat: vi.fn().mockRejectedValue(enoent()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.write(leaf, new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert — the ENOTDIR propagated and mapped; the write never ran.
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
        expect(fsOps.writeFile).not.toHaveBeenCalled();
      });
    });
  });
});

describe('NodeFileSystem — containment prefix precompute (DI)', () => {
  const fileStat = {
    ctimeMs: BigInt(0),
    mtimeMs: BigInt(0),
    dev: BigInt(0),
    ino: BigInt(0),
    mode: BigInt(0o100644),
    uid: BigInt(0),
    gid: BigInt(0),
    size: BigInt(0),
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };

  // The "N lstats under the same parent normalise the constant parent
  // exactly twice, the child exactly once" oracle used to prove the
  // pre-check/cached-post-check split of the old per-parent containment
  // VERDICT cache. `lstat()` moved to the syscall-free `resolveRead`, and
  // the write guard's post-check now runs unconditionally on every call
  // (no verdict is ever cached) — so the oracle no longer describes a live
  // mechanism anywhere. The equivalent parent-realpath-cache regression
  // coverage (still load-bearing for every write surface) lives in
  // "NodeFileSystem — write guard per-call containment post-check (DI)"
  // above, via `rm`.

  describe('Given a child the root contains (equal to it, or strictly nested under it)', () => {
    describe('When lstat runs', () => {
      it.each([
        {
          label: 'a root-equal child is contained on posix (=== arm)',
          rootDir: '/root',
          policy: posixPolicy,
          leaf: '/root',
        },
        {
          label: 'a nested child is contained on posix (startsWith arm)',
          rootDir: '/root',
          policy: posixPolicy,
          leaf: '/root/sub/leaf',
        },
        {
          label: 'a root-equal child is contained on windows (=== arm)',
          rootDir: 'C:\\Root',
          policy: windowsPolicy,
          leaf: 'C:\\Root',
        },
        {
          label: 'a nested, case-folded child is contained on windows (startsWith arm)',
          rootDir: 'C:\\Root',
          policy: windowsPolicy,
          leaf: 'c:\\root\\x',
        },
      ])('Then $label', async ({ rootDir, policy, leaf }) => {
        // Arrange
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue(fileStat),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: policy, fsOps: fsOps });

        // Act
        const result = await sut.lstat(leaf);

        // Assert
        expect(result.isFile).toBe(true);
      });
    });
  });

  describe("Given a prefix-only sibling '/root-evil' vs root '/root'", () => {
    describe('When lstat runs', () => {
      it('Then PERMISSION_DENIED', async () => {
        // Arrange
        const rootDir = '/root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue(fileStat),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.lstat('/root-evil/leaf');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe("Given a prefix-only sibling 'C:\\Root-evil' vs root 'C:\\Root' (windows)", () => {
    describe('When lstat runs', () => {
      it('Then PERMISSION_DENIED', async () => {
        // Arrange
        const rootDir = 'C:\\Root';
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue(fileStat),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps: fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.lstat('C:\\Root-evil\\leaf');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given a rootDir whose realpath differs from the raw root', () => {
    describe('When a child of the canonical root is lstat-ed', () => {
      it('Then it is admitted via the canonical +sep prefix', async () => {
        // Arrange — realpath(rootDir) resolves to a DIFFERENT canonical root.
        // A child contained only by the canonical form must be admitted,
        // proving the canonical prefix is unioned into the root set.
        const rootDir = '/root';
        const canonicalRoot = '/canonical-root';
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === rootDir) return canonicalRoot;
          if (input === canonicalRoot) return canonicalRoot;
          throw enoent();
        });
        const fsOps = fakeFsOps({
          realpath,
          lstat: vi.fn().mockResolvedValue(fileStat),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps: fsOps });

        // Act
        const result = await sut.lstat('/canonical-root/leaf');

        // Assert
        expect(result.isFile).toBe(true);
      });
    });
  });

  describe('Given a root beneath a regular file', () => {
    const FILE = '/linked/file';
    /** `/linked` leads to `/real`; the file stands there, and nothing can lie below it. */
    const beneathFile = () => {
      const realpath = vi.fn().mockImplementation(async (input: string) => {
        if (input === FILE) return '/real/file';
        throw enotdir();
      });
      const lstat = vi.fn().mockRejectedValue(enotdir());
      const fsOps = fakeFsOps({ realpath, lstat });
      const sut = new NodeFileSystem(`${FILE}/z`, { pathPolicy: posixPolicy, fsOps });
      return { sut, fsOps };
    };

    describe('When a path below the root is read', () => {
      it('Then it refuses as beneath a file, with no raw errno', async () => {
        // Arrange
        const { sut } = beneathFile();

        // Act
        const result = await sut.lstat(`${FILE}/z/HEAD`).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'NOT_A_DIRECTORY',
          path: `${FILE}/z/HEAD`,
        });
      });
    });

    describe.each([
      { place: 'the file itself', target: FILE },
      { place: 'the file by its real path', target: '/real/file' },
      { place: 'beside the root', target: `${FILE}/zz` },
      { place: 'beside the file', target: '/real/other' },
    ])('When $place is read', ({ target }) => {
      it('Then it is outside the root', async () => {
        // Arrange
        const { sut } = beneathFile();

        // Act
        const result = await sut.lstat(target).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: target });
      });
    });

    describe('When a path below the root is written', () => {
      it('Then it refuses and nothing is written', async () => {
        // Arrange
        const { sut, fsOps } = beneathFile();

        // Act
        const result = await sut.writeUtf8(`${FILE}/z/HEAD`, 'x').catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
        expect(fsOps.writeFile).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a root whose entire path is unresolvable (unmounted volume)', () => {
    describe('When exists probes a child of that root', () => {
      it('Then the lexical root gates it and no raw errno escapes', async () => {
        // Arrange — every realpath (root, ancestors, volume root) ENOENTs,
        // the unmounted-drive shape. The root must fall back to its lexical
        // form rather than rejecting the whole adapter unmapped.
        const realpath = vi.fn().mockRejectedValue(enoent());
        const sut = new NodeFileSystem('/gone', {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        // Act
        const result = await sut.exists('/gone/file');

        // Assert — inside the lexical root, target absent.
        expect(result).toBe(false);
      });
    });

    describe('When the nearest-existing walk fails with a non-ENOENT errno', () => {
      it('Then that errno propagates instead of being swallowed', async () => {
        // Arrange — realpath('/gone/missing') ENOENTs (triggering the
        // nearest-existing fallback) but the ancestor probe EACCESes.
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === '/gone/missing') throw enoent();
          throw eacces();
        });
        const sut = new NodeFileSystem('/gone/missing', {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        // Act
        let caught: unknown;
        try {
          await sut.exists('/gone/missing/file');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as NodeJS.ErrnoException).code).toBe('EACCES');
      });
    });

    describe('When write targets a child of that root', () => {
      it('Then the raw ENOENT that escapes realpathNearestExisting`s final root probe maps to FILE_NOT_FOUND', async () => {
        // Arrange — every realpath ENOENTs, including the final,
        // try/catch-free `fsOps.realpath(root)` fallback inside
        // `realpathNearestExisting`. That raw ENOENT propagates all the way
        // out of `realpathForCreation` and must be mapped by
        // `resolveWrite`'s own catch, not swallowed or misreported.
        const realpath = vi.fn().mockRejectedValue(enoent());
        const sut = new NodeFileSystem('/gone', {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        // Act
        let caught: unknown;
        try {
          await sut.write('/gone/missing/file', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
      });
    });
  });
});

describe('NodeFileSystem — resolveWrite `..`-and-separator prefilter (DI)', () => {
  describe('Given a POSIX absolute path with no `..` segment', () => {
    describe('When mkdir resolves it', () => {
      it('Then policy.resolve is never called (fast path)', async () => {
        // Arrange
        const resolveSpy = vi.spyOn(posixPolicy, 'resolve');
        const realpath = vi.fn().mockResolvedValue('/root');
        const sut = new NodeFileSystem('/root', {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        try {
          // Act
          await sut.mkdir('/root/sub');

          // Assert
          expect(resolveSpy).not.toHaveBeenCalled();
        } finally {
          resolveSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a Windows absolute path already in native-separator form with no `..`', () => {
    describe('When mkdir resolves it', () => {
      it('Then policy.resolve is never called (fast path)', async () => {
        // Arrange
        const resolveSpy = vi.spyOn(windowsPolicy, 'resolve');
        const realpath = vi.fn().mockResolvedValue('C:\\Root');
        const sut = new NodeFileSystem('C:\\Root', {
          pathPolicy: windowsPolicy,
          fsOps: fakeFsOps({ realpath }),
        });

        try {
          // Act
          await sut.mkdir('C:\\Root\\sub');

          // Assert
          expect(resolveSpy).not.toHaveBeenCalled();
        } finally {
          resolveSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a Windows absolute path carrying a foreign `/` separator with no `..`', () => {
    describe('When mkdir resolves it', () => {
      it('Then policy.resolve still runs and the result is native-separator (the fold is not skipped)', async () => {
        // Arrange — mixed separators are contractually accepted; skipping
        // resolve() here would hand `realpathForCreation`'s fallback
        // walk-up an un-splittable single segment (it splits on
        // `policy.sep` alone), silently bypassing the per-ancestor
        // realpath/symlink check.
        const mkdirSpy = vi.fn().mockResolvedValue(undefined);
        const realpath = vi.fn().mockResolvedValue('C:\\Root');
        const sut = new NodeFileSystem('C:\\Root', {
          pathPolicy: windowsPolicy,
          fsOps: fakeFsOps({ realpath, mkdir: mkdirSpy }),
        });

        // Act
        await sut.mkdir('C:\\Root/sub');

        // Assert
        expect(mkdirSpy).toHaveBeenCalledWith('C:\\Root\\sub', { recursive: true });
      });
    });
  });

  describe('Given a POSIX absolute path with an embedded `..` segment', () => {
    describe('When mkdir resolves it', () => {
      it('Then policy.resolve still runs and the `..` is collapsed', async () => {
        // Arrange
        const mkdirSpy = vi.fn().mockResolvedValue(undefined);
        const realpath = vi.fn().mockResolvedValue('/root');
        const sut = new NodeFileSystem('/root', {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({ realpath, mkdir: mkdirSpy }),
        });

        // Act
        await sut.mkdir('/root/sub/../other');

        // Assert
        expect(mkdirSpy).toHaveBeenCalledWith('/root/other', { recursive: true });
      });
    });
  });
});

describe('NodeFileSystem — rmRecursive parent-realpath invalidation (DI)', () => {
  const rootDir = '/root';
  const CHILD = '/root/sub/a.bin';

  /**
   * A tree `/root/sub/a.bin` whose directory removal fails: the child is gone
   * by then, so every cached realpath under `/root/sub` describes a tree that
   * no longer has that shape.
   */
  const partialRemovalOps = (realpathSpy: (input: string) => Promise<string>) =>
    fakeFsOps({
      realpath: realpathSpy as unknown as FsOperations['realpath'],
      open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
      lstat: vi.fn().mockImplementation(async (input: string) => {
        if (input === '/root/sub') return entry('directory', 2);
        if (input === CHILD) return entry('file', 3);
        throw enoent();
      }),
      readdir: vi.fn().mockResolvedValue([listed('a.bin')]),
      rmdir: vi.fn().mockRejectedValue(eacces()),
    });

  describe('Given a cached parent realpath and a recursive removal that fails partway', () => {
    describe('When a later write resolves the same parent', () => {
      it('Then the parent is realpathed afresh — the failed removal cleared the cache', async () => {
        // Arrange
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: posixPolicy,
          fsOps: partialRemovalOps(realpathSpy),
        });
        await sut.write(CHILD, new Uint8Array([1]));
        await expect(sut.rmRecursive('/root/sub')).rejects.toBeInstanceOf(TsgitError);
        const before = realpathSpy.mock.calls.filter(([arg]) => arg === '/root/sub').length;

        // Act
        await sut.write('/root/sub/b.bin', new Uint8Array([2]));

        // Assert
        const after = realpathSpy.mock.calls.filter(([arg]) => arg === '/root/sub').length;
        expect(after).toBe(before + 1);
      });
    });
  });
});

/**
 * A synthetic `FsOperations` for `removeTreeConcurrency`-boundary tests:
 * `lstat`/`readdir` respond deterministically (no real disk I/O, so no
 * OS-scheduling jitter) — `rootDir` is a directory with `width` regular-file
 * children. `rm` is instrumented to count in-flight calls, gated on a
 * resolved-next-tick promise so a full worker burst is observable before any
 * of them settle.
 */
function fakeRemoveTreeFsOps(
  rootDir: string,
  width: number,
): { readonly fsOps: FsOperations; readonly getMaxInFlight: () => number } {
  let inFlight = 0;
  let maxInFlight = 0;
  const children = Array.from({ length: width }, (_unused, i) => listed(`f${i}.txt`));
  const fsOps = fakeFsOps({
    realpath: vi.fn().mockImplementation(async (input: string) => input),
    lstat: vi
      .fn()
      .mockImplementation(async (input: string) =>
        input === rootDir ? entry('directory', 1) : entry('file', 2),
      ),
    readdir: vi
      .fn()
      .mockImplementation(async (input: string) => (input === rootDir ? children : [])),
    rm: vi.fn().mockImplementation(async () => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await Promise.resolve();
      inFlight -= 1;
    }),
    rmdir: vi.fn().mockResolvedValue(undefined),
  });
  return { fsOps, getMaxInFlight: () => maxInFlight };
}

describe('NodeFileSystem rmdir', () => {
  const rootDir = '/root';
  const codeOf = async (run: () => Promise<void>): Promise<unknown> => {
    try {
      await run();
    } catch (err) {
      return err instanceof TsgitError ? errorDataCode(err) : err;
    }
    return undefined;
  };
  const rmdirRejecting = (rejection: unknown): FsOperations =>
    fakeFsOps({
      realpath: vi.fn().mockImplementation(async (input: string) => input),
      rmdir: vi.fn().mockRejectedValue(rejection),
    });

  describe('Given a platform reporting a non-empty directory as EEXIST', () => {
    describe('When rmdir runs', () => {
      it('Then it refuses DIRECTORY_NOT_EMPTY', async () => {
        // Arrange
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: posixPolicy,
          fsOps: rmdirRejecting(eexist()),
        });

        // Act
        const result = await codeOf(() => sut.rmdir('/root/d'));

        // Assert
        expect(result).toBe('DIRECTORY_NOT_EMPTY');
      });
    });
  });

  describe('Given a removal rejecting with something that is not an errno error', () => {
    describe('When rmdir runs', () => {
      it('Then that rejection propagates untouched', async () => {
        // Arrange
        const failure = new Error('disk gone');
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: posixPolicy,
          fsOps: rmdirRejecting(failure),
        });

        // Act
        const result = await sut.rmdir('/root/d').catch((err: unknown) => err);

        // Assert
        expect(result).toBe(failure);
      });
    });
  });

  describe('Given a cached parent realpath and a removed directory', () => {
    describe('When a later write resolves the same parent', () => {
      it('Then the parent is realpathed afresh — the removal cleared the cache', async () => {
        // Arrange
        const realpathSpy = vi.fn().mockImplementation(async (input: string) => input);
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({
            realpath: realpathSpy as unknown as FsOperations['realpath'],
            open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
            rmdir: vi.fn().mockResolvedValue(undefined),
          }),
        });
        await sut.write('/root/sub/a.bin', new Uint8Array([1]));
        await sut.rmdir('/root/sub');
        const before = realpathSpy.mock.calls.filter(([arg]) => arg === '/root/sub').length;

        // Act
        await sut.write('/root/sub/b.bin', new Uint8Array([2]));

        // Assert
        const after = realpathSpy.mock.calls.filter(([arg]) => arg === '/root/sub').length;
        expect(after).toBe(before + 1);
      });
    });
  });

  describe('Given posixPolicy and an empty directory', () => {
    describe('When rmdir runs', () => {
      it('Then it is one rmdir syscall: lstat is never called', async () => {
        // Arrange
        const lstatSpy = vi.fn().mockResolvedValue(entry('directory', 2));
        const rmdirSpy = vi.fn().mockResolvedValue(undefined);
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: posixPolicy,
          fsOps: fakeFsOps({
            realpath: vi.fn().mockImplementation(async (input: string) => input),
            lstat: lstatSpy,
            rmdir: rmdirSpy,
          }),
        });

        // Act
        await sut.rmdir('/root/d');

        // Assert
        expect(rmdirSpy).toHaveBeenCalledTimes(1);
        expect(rmdirSpy).toHaveBeenCalledWith('/root/d');
        expect(lstatSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given windowsPolicy, whose own rmdir does not enforce the POSIX kind rules', () => {
    // Windows' rmdir reports a regular file as ENOENT and removes a symlink
    // to a directory, while a missing entry is ENOENT from both syscalls.
    const windowsLike = (kind: Parameters<typeof entry>[0] | 'absent') => {
      const rmdirSpy =
        kind === 'directory' || kind === 'symlink'
          ? vi.fn().mockResolvedValue(undefined)
          : vi.fn().mockRejectedValue(enoent());
      const lstat =
        kind === 'absent'
          ? vi.fn().mockRejectedValue(enoent())
          : vi.fn().mockResolvedValue(entry(kind, 2));
      const sut = new NodeFileSystem('C:\\Root', {
        pathPolicy: windowsPolicy,
        fsOps: fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat,
          rmdir: rmdirSpy,
        }),
      });
      return { sut, rmdirSpy };
    };

    describe('When rmdir targets a regular file the platform reports as ENOENT', () => {
      it('Then it refuses NOT_A_DIRECTORY without calling rmdir', async () => {
        // Arrange
        const { sut, rmdirSpy } = windowsLike('file');

        // Act
        const result = await codeOf(() => sut.rmdir('C:\\Root\\f.bin'));

        // Assert
        expect(result).toBe('NOT_A_DIRECTORY');
        expect(rmdirSpy).not.toHaveBeenCalled();
      });
    });

    describe('When rmdir targets a symlink to a directory the platform would remove', () => {
      it('Then it refuses NOT_A_DIRECTORY without calling rmdir', async () => {
        // Arrange
        const { sut, rmdirSpy } = windowsLike('symlink');

        // Act
        const result = await codeOf(() => sut.rmdir('C:\\Root\\link'));

        // Assert
        expect(result).toBe('NOT_A_DIRECTORY');
        expect(rmdirSpy).not.toHaveBeenCalled();
      });
    });

    describe('When rmdir targets an empty directory', () => {
      it('Then it delegates to rmdir once', async () => {
        // Arrange
        const { sut, rmdirSpy } = windowsLike('directory');

        // Act
        await sut.rmdir('C:\\Root\\d');

        // Assert
        expect(rmdirSpy).toHaveBeenCalledTimes(1);
        expect(rmdirSpy).toHaveBeenCalledWith('C:\\Root\\d');
      });
    });

    describe('When rmdir targets an absent entry', () => {
      it('Then rmdir reports it as FILE_NOT_FOUND', async () => {
        // Arrange
        const { sut, rmdirSpy } = windowsLike('absent');

        // Act
        const result = await codeOf(() => sut.rmdir('C:\\Root\\gone'));

        // Assert
        expect(result).toBe('FILE_NOT_FOUND');
        expect(rmdirSpy).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('NodeFileSystem — options object (DI)', () => {
  describe('Given no `rootsArePreResolved` option', () => {
    describe('When `exists` resolves the root set for the first time', () => {
      it('Then `fsOps.realpath` canonicalizes the root', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockResolvedValue(rootDir);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { fsOps });

        // Act
        await sut.exists('/root/a');

        // Assert
        expect(realpathSpy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given `rootsArePreResolved: true`', () => {
    describe('When `exists` resolves the root set for the first time', () => {
      it('Then `fsOps.realpath` is never called', async () => {
        // Arrange
        const rootDir = '/root';
        const realpathSpy = vi.fn().mockResolvedValue(rootDir);
        const fsOps = fakeFsOps({ realpath: realpathSpy });
        const sut = new NodeFileSystem(rootDir, { fsOps, rootsArePreResolved: true });

        // Act
        await sut.exists('/root/a');

        // Assert
        expect(realpathSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given an injected `fsOps`', () => {
    describe('When `exists` runs', () => {
      it('Then the injected fake answers the probe, not the real filesystem', async () => {
        // Arrange
        const rootDir = '/root';
        const statSpy = vi.fn().mockResolvedValue({});
        const fsOps = fakeFsOps({ realpath: vi.fn().mockResolvedValue(rootDir), stat: statSpy });
        const sut = new NodeFileSystem(rootDir, { fsOps });

        // Act
        await sut.exists('/root/a');

        // Assert
        expect(statSpy).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given an injected `pathPolicy`', () => {
    describe('When a backslash path is probed', () => {
      it('Then it resolves under that policy', async () => {
        // Arrange
        const rootDir = 'C:\\root';
        const statSpy = vi.fn().mockResolvedValue({});
        const fsOps = fakeFsOps({ realpath: vi.fn().mockResolvedValue(rootDir), stat: statSpy });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: windowsPolicy, fsOps });

        // Act
        const result = await sut.exists('C:\\root\\a');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given no `removeTreeConcurrency` option', () => {
    describe('When `rmRecursive` removes a 16-entry directory', () => {
      it('Then concurrent removals peak at the historical default of 8', async () => {
        // Arrange
        const rootDir = '/root';
        const { fsOps, getMaxInFlight } = fakeRemoveTreeFsOps(rootDir, 16);
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        await sut.rmRecursive(rootDir);

        // Assert
        expect(getMaxInFlight()).toBe(8);
      });
    });
  });

  describe('Given `removeTreeConcurrency: 2`', () => {
    describe('When `rmRecursive` removes a 16-entry directory', () => {
      it('Then concurrent removals peak at 2', async () => {
        // Arrange
        const rootDir = '/root';
        const { fsOps, getMaxInFlight } = fakeRemoveTreeFsOps(rootDir, 16);
        const sut = new NodeFileSystem(rootDir, {
          pathPolicy: posixPolicy,
          fsOps,
          removeTreeConcurrency: 2,
        });

        // Act
        await sut.rmRecursive(rootDir);

        // Assert
        expect(getMaxInFlight()).toBe(2);
      });
    });
  });
});

describe('NodeFileSystem.lstat — sync arm (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';

  describe('Given a policy-bearing adapter', () => {
    describe('When lstat is called', () => {
      it('Then lstatSync is called with (real, { bigint: true }) and the async arm is not', async () => {
        // Arrange
        const asyncLstat = vi.fn();
        const lstatSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: asyncLstat,
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        await sut.lstat(target);

        // Assert
        expect(lstatSync).toHaveBeenCalledWith(target, { bigint: true });
        expect(asyncLstat).not.toHaveBeenCalled();
      });
    });

    describe.each(ERRNO_TABLE)('When lstatSync throws $code', ({ code, expectedCode }) => {
      it(`Then it rejects with ${expectedCode}`, async () => {
        // Arrange
        const lstatSync = vi.fn(() => {
          throw errnoOf(code);
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.lstat(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe(expectedCode);
      });
    });

    describe('When lstatSync throws a non-errno error', () => {
      it('Then it rejects with the same error instance', async () => {
        // Arrange
        const error = new TypeError('boom');
        const lstatSync = vi.fn(() => {
          throw error;
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act & Assert
        await expect(sut.lstat(target)).rejects.toBe(error);
      });
    });
  });
});

describe('NodeFileSystem.stat — sync arm (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';

  describe('Given a policy-bearing adapter', () => {
    describe('When stat is called', () => {
      it('Then statSync is called with (real, { bigint: true }) and the async arm is not', async () => {
        // Arrange
        const asyncStat = vi.fn();
        const statSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: asyncStat,
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        await sut.stat(target);

        // Assert
        expect(statSync).toHaveBeenCalledWith(target, { bigint: true });
        expect(asyncStat).not.toHaveBeenCalled();
      });
    });

    describe.each(ERRNO_TABLE)('When statSync throws $code', ({ code, expectedCode }) => {
      it(`Then it rejects with ${expectedCode}`, async () => {
        // Arrange
        const statSync = vi.fn(() => {
          throw errnoOf(code);
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.stat(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe(expectedCode);
      });
    });

    describe('When statSync throws a non-errno error', () => {
      it('Then it rejects with the same error instance', async () => {
        // Arrange
        const error = new TypeError('boom');
        const statSync = vi.fn(() => {
          throw error;
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act & Assert
        await expect(sut.stat(target)).rejects.toBe(error);
      });
    });
  });
});

describe('NodeFileSystem.exists — sync arm (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';
  const parent = '/root';

  describe('Given a policy-bearing adapter', () => {
    describe('When statSync answers the miss without throwing, and the parent is a directory', () => {
      it('Then exists resolves false, and the async arm is not called', async () => {
        // Arrange — the common case: `throwIfNoEntry: false` answers the leaf
        // miss with `undefined`, no throw paid at all; the disambiguating
        // parent probe succeeds and confirms an ordinary directory, so the
        // miss is plain absence.
        const asyncStat = vi.fn();
        const statSync = missAwareStat(
          () => undefined,
          () => bigintDirStat,
        );
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          stat: asyncStat,
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.exists(target);

        // Assert
        expect(result).toBe(false);
        expect(statSync).toHaveBeenCalledWith(target, { bigint: true, throwIfNoEntry: false });
        expect(statSync).toHaveBeenCalledWith(parent, { bigint: true });
        expect(asyncStat).not.toHaveBeenCalled();
      });
    });

    describe('When statSync returns a stat object', () => {
      it('Then exists resolves true', async () => {
        // Arrange
        const statSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.exists(target);

        // Assert
        expect(result).toBe(true);
      });
    });

    describe('When the miss disambiguates against a parent that is itself a plain file', () => {
      it('Then it rejects with NOT_A_DIRECTORY', async () => {
        // Arrange — the parent probe SUCCEEDS (no throw) but reports a file,
        // not a directory: the direct "immediate parent is the culprit" case.
        const statSync = missAwareStat(
          () => undefined,
          () => bigintFileStat,
        );
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.exists(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
      });
    });

    describe('When the miss disambiguates against a parent whose OWN resolution throws ENOTDIR', () => {
      it('Then it rejects with NOT_A_DIRECTORY', async () => {
        // Arrange — a grandparent-is-a-file case: resolving the immediate
        // parent's own path fails with ENOTDIR before it ever answers.
        const statSync = missAwareStat(
          () => undefined,
          () => enotdir(),
        );
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.exists(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
      });
    });

    describe('When the miss disambiguates against a parent that is ALSO absent', () => {
      it('Then exists resolves false (a missing ancestor is still plain absence)', async () => {
        // Arrange
        const statSync = missAwareStat(
          () => undefined,
          () => enoent(),
        );
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.exists(target);

        // Assert
        expect(result).toBe(false);
      });
    });

    describe('When statSync throws a non-errno error', () => {
      it('Then it rejects with the same error instance', async () => {
        // Arrange
        const error = new TypeError('boom');
        const statSync = vi.fn(() => {
          throw error;
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act & Assert
        await expect(sut.exists(target)).rejects.toBe(error);
      });
    });

    describe('When the disambiguating parent probe throws a non-errno error', () => {
      it('Then it rejects with the same error instance', async () => {
        // Arrange
        const error = new TypeError('boom');
        const statSync = missAwareStat(
          () => undefined,
          () => error,
        );
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act & Assert
        await expect(sut.exists(target)).rejects.toBe(error);
      });
    });
  });
});

describe('NodeFileSystem.readlink — sync arm (DI)', () => {
  const rootDir = '/root';
  const link = '/root/link.txt';
  const target = '/root/target.txt';

  describe('Given a policy-bearing adapter', () => {
    describe('When readlink is called', () => {
      it('Then readlinkSync is called and the async arm is not', async () => {
        // Arrange
        const asyncReadlink = vi.fn();
        const readlinkSync = vi.fn().mockReturnValue(target);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readlink: asyncReadlink,
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readlinkSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.readlink(link);

        // Assert
        expect(result).toBe(target);
        expect(readlinkSync).toHaveBeenCalledWith(link);
        expect(asyncReadlink).not.toHaveBeenCalled();
      });
    });

    describe('When readlinkSync throws EINVAL', () => {
      it('Then it rejects with UNSUPPORTED_OPERATION, as the async arm maps it', async () => {
        // Arrange
        const readlinkSync = vi.fn(() => {
          throw einval();
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readlinkSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.readlink(link);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('UNSUPPORTED_OPERATION');
      });
    });
  });
});

describe('NodeFileSystem.lexists — sync arm (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';
  const parent = '/root';

  describe('Given a policy-bearing adapter', () => {
    describe('When lstatSync answers the miss without throwing, and the parent is a directory', () => {
      it('Then lexists resolves false, and the async arm is not called', async () => {
        // Arrange — the common case: `throwIfNoEntry: false` answers the leaf
        // miss with `undefined`, no throw paid at all; the disambiguating
        // parent probe (always `statSync` — the parent must be resolved
        // following symlinks, whichever probe the leaf itself used) confirms
        // an ordinary directory, so the miss is plain absence.
        const asyncLstat = vi.fn();
        const lstatSync = vi.fn().mockReturnValue(undefined);
        const statSync = vi.fn().mockReturnValue(bigintDirStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: asyncLstat,
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync, statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.lexists(target);

        // Assert
        expect(result).toBe(false);
        expect(lstatSync).toHaveBeenCalledWith(target, { bigint: true, throwIfNoEntry: false });
        expect(statSync).toHaveBeenCalledWith(parent, { bigint: true });
        expect(asyncLstat).not.toHaveBeenCalled();
      });
    });

    describe('When lstatSync returns a stat object', () => {
      it('Then lexists resolves true', async () => {
        // Arrange
        const lstatSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.lexists(target);

        // Assert
        expect(result).toBe(true);
      });
    });

    describe('When the miss disambiguates against a parent that is itself a plain file', () => {
      it('Then it rejects with NOT_A_DIRECTORY', async () => {
        // Arrange — the parent probe SUCCEEDS (no throw) but reports a file,
        // not a directory: the direct "immediate parent is the culprit" case.
        const lstatSync = vi.fn().mockReturnValue(undefined);
        const statSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync, statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.lexists(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
      });
    });

    describe('When the miss disambiguates against a parent whose OWN resolution throws ENOTDIR', () => {
      it('Then it rejects with NOT_A_DIRECTORY', async () => {
        // Arrange — a grandparent-is-a-file case: resolving the immediate
        // parent's own path fails with ENOTDIR before it ever answers.
        const lstatSync = vi.fn().mockReturnValue(undefined);
        const statSync = vi.fn(() => {
          throw enotdir();
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync, statSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        let caught: unknown;
        try {
          await sut.lexists(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
      });
    });
  });
});

describe('NodeFileSystem — sync arm turn budget (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';

  describe('Given a policy whose budget admit() returns a pending promise', () => {
    describe('When a sync arm runs', () => {
      it('Then the sync op does not run until the promise resolves, and charge receives now()', async () => {
        // Arrange — `admit` returns `pending` on its FIRST call only, then
        // `undefined`: `runWithinBudget` re-admits in a loop, and a real
        // `TurnBudget` always eventually clears (never stays pending
        // forever), so a faithful fake must too.
        let resolveAdmit!: () => void;
        const pending = new Promise<void>((resolve) => {
          resolveAdmit = resolve;
        });
        let admitted = false;
        const charge = vi.fn();
        const budget: TurnBudget = {
          admit: () => {
            if (admitted) return undefined;
            admitted = true;
            return pending;
          },
          charge,
          now: () => 42,
        };
        const lstatSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ lstatSync }), budget);
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const call = sut.lstat(target);
        await Promise.resolve();
        await Promise.resolve();

        // Assert — not yet admitted
        expect(lstatSync).not.toHaveBeenCalled();

        // Act — admit resolves
        resolveAdmit();
        await call;

        // Assert
        expect(lstatSync).toHaveBeenCalledTimes(1);
        expect(charge).toHaveBeenCalledWith(42);
      });
    });
  });
});

describe('NodeFileSystem — canonicalizeRoots sync arm (DI)', () => {
  describe('Given a policy-bearing adapter', () => {
    describe('When the first exists call resolves the root', () => {
      it('Then realpathSync.native is called with the root and fsOps.realpath is not', async () => {
        // Arrange
        const rootDir = '/root';
        const native = vi.fn().mockReturnValue(rootDir);
        const realpath = vi.fn().mockRejectedValue(enoent());
        const statSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({ realpath });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync, realpathSync: { native } }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        await sut.exists('/root/child.txt');

        // Assert
        expect(native).toHaveBeenCalledWith(rootDir);
        expect(realpath).not.toHaveBeenCalled();
      });
    });

    describe('When realpathSync.native rejects the root with ENOENT', () => {
      it('Then the nearest-existing async fallback still resolves the canonical prefix', async () => {
        // Arrange — the root itself is missing; the raw errno from
        // `realpathSync.native` must stay classifiable by `canonicalizeRoots`'
        // own ENOENT check, not pre-mapped by `runSync`.
        const rootDir = '/root/missing';
        const native = vi.fn(() => {
          throw enoent();
        });
        const realpath = vi.fn().mockImplementation(async (input: string) => {
          if (input === '/root') return '/root';
          throw enoent();
        });
        const statSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({ realpath });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ statSync, realpathSync: { native } }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.exists('/root/missing/child.txt');

        // Assert
        expect(result).toBe(true);
        expect(native).toHaveBeenCalledWith(rootDir);
      });
    });
  });
});

/** An always-admitting `TurnBudget`, built inline where a test needs a custom `maxSyncReadBytes`. */
const alwaysAdmit = (): TurnBudget => ({ admit: () => undefined, charge: vi.fn(), now: () => 0 });

/**
 * A `readSync` fake that serves `content`, honouring the explicit `position`
 * argument. Every parameter after `dest` defaults so the mock's inferred
 * type stays assignable to `SyncFsOperations['readSync']`'s overloaded
 * signature (its shortest overload has a two-argument minimum arity).
 */
const syncReaderOf = (content: Buffer) =>
  vi.fn(
    (
      _fd: number,
      dest: NodeJS.ArrayBufferView,
      offset = 0,
      length = dest.byteLength,
      position: fs.ReadPosition | null = null,
    ): number => {
      const at = Number(position ?? 0);
      const remaining = content.length - at;
      if (remaining <= 0) return 0;
      const toCopy = Math.min(length, remaining);
      const view = Buffer.from(dest.buffer, dest.byteOffset, dest.byteLength);
      content.copy(view, offset, at, at + toCopy);
      return toCopy;
    },
  );

/** An async `readAsync` fake that serves `content`, honouring the explicit `position` argument. */
const asyncReaderOf = (content: Buffer) =>
  vi.fn(
    async (
      _fd: number,
      dest: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number,
    ): Promise<number> => {
      const remaining = content.length - position;
      if (remaining <= 0) return 0;
      const toCopy = Math.min(length, remaining);
      const view = Buffer.from(dest.buffer, dest.byteOffset, dest.byteLength);
      content.copy(view, offset, position, position + toCopy);
      return toCopy;
    },
  );

describe('NodeFileSystem.read + readUtf8 — small regular-file sync arm (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';
  const content = Buffer.from('hello world', 'utf8');
  const FD = 7;

  describe('Given a policy-bearing adapter and a file under the gate', () => {
    describe('When read is called', () => {
      it('Then openSync/fstatSync/readSync/closeSync run in order and fsOps.readFile is not called', async () => {
        // Arrange
        const asyncReadFile = vi.fn();
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: content.length });
        const readSync = syncReaderOf(content);
        const closeSync = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile: asyncReadFile,
        });
        const syncIo = fakeSyncIoPolicy(
          fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        );
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.read(target);

        // Assert
        expect(result).toEqual(new Uint8Array(content));
        expect(asyncReadFile).not.toHaveBeenCalled();
        expect(Math.min(...openSync.mock.invocationCallOrder)).toBeLessThan(
          Math.min(...fstatSync.mock.invocationCallOrder),
        );
        expect(Math.min(...fstatSync.mock.invocationCallOrder)).toBeLessThan(
          Math.min(...readSync.mock.invocationCallOrder),
        );
        expect(Math.max(...readSync.mock.invocationCallOrder)).toBeLessThan(
          Math.min(...closeSync.mock.invocationCallOrder),
        );
      });
    });

    describe('When read opens the file', () => {
      it('Then openSync receives O_RDONLY combined with this platform’s O_NONBLOCK', async () => {
        // Arrange — pins the flag NodeFileSystem actually computes on the
        // platform running this suite. `fs.constants.O_NONBLOCK` is a real
        // Node constant on every CI OS except Windows (where it is
        // `undefined` and the `?? 0` fallback applies instead) — that
        // fallback arm is exercised on the Windows CI job, not here.
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: content.length });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(
          fakeSyncFsOps({
            openSync,
            fstatSync,
            readSync: syncReaderOf(content),
            closeSync: vi.fn(),
          }),
        );
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        await sut.read(target);

        // Assert
        expect(openSync).toHaveBeenCalledWith(
          target,
          fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
        );
      });
    });

    describe('When readUtf8 is called', () => {
      it('Then it decodes the sync bytes and fsOps.readFile is not called', async () => {
        // Arrange
        const asyncReadFile = vi.fn();
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: content.length });
        const readSync = syncReaderOf(content);
        const closeSync = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile: asyncReadFile,
        });
        const syncIo = fakeSyncIoPolicy(
          fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        );
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.readUtf8(target);

        // Assert
        expect(result).toBe(content.toString('utf8'));
        expect(asyncReadFile).not.toHaveBeenCalled();
      });
    });

    describe('When the fill loop needs a second read (a short first read)', () => {
      it('Then the second readSync call requests exactly the remaining length, not size + filled', async () => {
        // Arrange — the first read returns fewer bytes than requested (a real OS
        // read is allowed to do this even with more data available); the fill
        // loop's second call must ask for exactly what's left (`size - filled`),
        // never `size + filled` (would run the offset+length past the buffer).
        const size = 10;
        const firstChunk = 4;
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size });
        const readSync = vi
          .fn()
          .mockReturnValueOnce(firstChunk)
          .mockReturnValueOnce(size - firstChunk);
        const closeSync = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo = fakeSyncIoPolicy(
          fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        );
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        await sut.read(target);

        // Assert
        expect(readSync.mock.calls[1]?.[2]).toBe(firstChunk);
        expect(readSync.mock.calls[1]?.[3]).toBe(size - firstChunk);
      });
    });
  });
});

describe('NodeFileSystem.read — sync-to-async fallback rows (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';
  const FD = 9;
  const GATE = 8;

  describe('Given a policy-bearing adapter, When the sync probe finds a non-regular file', () => {
    it('Then read falls back to fsOps.readFile and still closes the descriptor', async () => {
      // Arrange
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => false, size: 0 });
      const closeSync = vi.fn();
      const readFile = vi.fn().mockResolvedValue(Buffer.from('fifo-data'));
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(Buffer.from('fifo-data')));
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(readFile).toHaveBeenCalledWith(target);
    });
  });

  describe('Given a policy-bearing adapter, When the file size is above the gate', () => {
    it('Then read reuses the probe descriptor for the async read and opens only once', async () => {
      // Arrange — the old expectation (close, then `fsOps.readFile` re-opens) was the
      // double-open bug this test now pins closed: the async completion must run on
      // the SAME descriptor the sync probe already opened, not a fresh one.
      const content = Buffer.from('big-file-payload');
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: content.length });
      const readAsync = asyncReaderOf(content);
      const closeSync = vi.fn();
      const readFile = vi.fn().mockRejectedValue(new Error('must not be called'));
      const open = vi.fn().mockRejectedValue(new Error('must not be called'));
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
        open,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(content));
      expect(openSync).toHaveBeenCalledTimes(1);
      expect(readAsync).toHaveBeenCalledWith(FD, expect.any(Buffer), 0, content.length, 0);
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(readFile).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    });
  });

  describe('Given a policy-bearing adapter, When the file above the gate shrinks before the async read completes', () => {
    it('Then read is served with the shorter view (no async fallback)', async () => {
      // Arrange — fstat reports GATE + 5 bytes, but only 3 bytes are actually
      // there: `readAsync`'s fill loop returns 0 before reaching the fstat'd size.
      const shrunk = Buffer.from('abc');
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: GATE + 5 });
      const readAsync = asyncReaderOf(shrunk);
      const closeSync = vi.fn();
      const readFile = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(shrunk));
      expect(readFile).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledWith(FD);
    });
  });

  describe('Given a policy-bearing adapter, When the file above the gate grows again during the async read', () => {
    it('Then read falls back to a fresh fsOps.readFile and still closes the held descriptor', async () => {
      // Arrange — fstat reports GATE + 1 bytes, but the EOF probe issued once the
      // async fill reaches that many bytes returns 1: the file grew again.
      const grown = Buffer.from('even-more-bytes-than-declared');
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: GATE + 1 });
      const readAsync = asyncReaderOf(grown);
      const closeSync = vi.fn();
      const readFile = vi.fn().mockResolvedValue(grown);
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(grown));
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(readFile).toHaveBeenCalledWith(target);
    });
  });

  describe('Given a policy-bearing adapter, When the file size equals the gate exactly', () => {
    it('Then read is served synchronously and fsOps.readFile is not called', async () => {
      // Arrange
      const content = Buffer.from('12345678'); // exactly GATE bytes
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: GATE });
      const readSync = syncReaderOf(content);
      const closeSync = vi.fn();
      const readFile = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(content));
      expect(readFile).not.toHaveBeenCalled();
    });
  });

  describe('Given a policy-bearing adapter, When the file grows between fstat and the EOF probe', () => {
    it('Then read discards the sync attempt and falls back to fsOps.readFile', async () => {
      // Arrange — fstat reports GATE bytes, but the extra 1-byte EOF probe
      // (issued once the fill loop reaches GATE) returns 1: the file grew.
      const grown = Buffer.from('123456789'); // GATE + 1 bytes now on disk
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: GATE });
      const readSync = syncReaderOf(grown);
      const closeSync = vi.fn();
      const readFile = vi.fn().mockResolvedValue(grown);
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(grown));
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(readFile).toHaveBeenCalledWith(target);
    });
  });

  describe('Given a policy-bearing adapter, When the file shrinks before the read completes', () => {
    it('Then read is served synchronously with the shorter view (no async fallback)', async () => {
      // Arrange — fstat reports GATE bytes, but only 4 bytes are actually
      // there: the fill loop's readSync returns 0 before reaching GATE.
      const shrunk = Buffer.from('1234');
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: GATE });
      const readSync = syncReaderOf(shrunk);
      const closeSync = vi.fn();
      const readFile = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.read(target);

      // Assert
      expect(result).toEqual(new Uint8Array(shrunk));
      expect(readFile).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledWith(FD);
    });
  });

  describe('Given a policy-bearing adapter, When readSync throws mid-fill', () => {
    it('Then closeSync still runs and the mapped error rejects (no async fallback)', async () => {
      // Arrange
      const error = eacces();
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: 4 });
      const readSync = vi.fn(() => {
        throw error;
      });
      const closeSync = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      let caught: unknown;
      try {
        await sut.read(target);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      expect(closeSync).toHaveBeenCalledWith(FD);
    });
  });

  describe('Given a policy-bearing adapter, When the file above the gate is larger than readFile accepts', () => {
    it('Then read hands the file to fsOps.readFile instead of filling the probe descriptor', async () => {
      // Arrange — a sparse file past 4 GiB: fs.read's 32-bit length would wrap
      const beyondReadFileLimit = 2 ** 32 + 5;
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: beyondReadFileLimit });
      const readAsync = vi.fn();
      const closeSync = vi.fn();
      const refusal = Object.assign(new Error('File size is greater than 2 GiB'), {
        code: 'ERR_FS_FILE_TOO_LARGE',
      });
      const readFile = vi.fn().mockRejectedValue(refusal);
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      let caught: unknown;
      try {
        await sut.read(target);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'filesystem',
        reason: 'ERR_FS_FILE_TOO_LARGE',
      });
      expect(readAsync).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(readFile).toHaveBeenCalledWith(target);
    });
  });

  describe('Given a policy-bearing adapter, When the file size is exactly MAX_REUSED_FD_READ_BYTES (2**31 - 1)', () => {
    it('Then read stays on the held descriptor instead of diverting to fsOps.readFile', async () => {
      // Arrange — one byte under the readFile-diversion boundary: the
      // over-gate arm must still finish on the SAME fd via fillAsync, never
      // close it early and hand the file to fsOps.readFile. The real
      // allocation is stubbed out too: this row's whole point is the
      // boundary value itself, not exercising a genuine ~2 GiB buffer on
      // every run.
      const atLimit = 2 ** 31 - 1;
      const allocUnsafeSlow = vi.spyOn(Buffer, 'allocUnsafeSlow').mockReturnValue(Buffer.alloc(0));
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: atLimit });
      const readAsync = asyncReaderOf(Buffer.alloc(0)); // empty: filled stops at 0, no huge copy
      const closeSync = vi.fn();
      const readFile = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      await sut.read(target);

      // Assert
      expect(readAsync).toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(allocUnsafeSlow).toHaveBeenCalledWith(atLimit);
    });
  });

  describe('Given a policy-bearing adapter, When the file size is exactly 2**31 (one past MAX_REUSED_FD_READ_BYTES)', () => {
    it('Then read closes the descriptor and diverts to fsOps.readFile', async () => {
      // Arrange — one byte past the boundary: the file is now large enough
      // that fs.read's 32-bit length parameter could wrap, so the over-gate
      // arm must divert to fsOps.readFile instead of reusing the fd.
      const onePastLimit = 2 ** 31;
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: onePastLimit });
      const readAsync = vi.fn();
      const closeSync = vi.fn();
      const readFile = vi.fn().mockResolvedValue(Buffer.alloc(0));
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      await sut.read(target);

      // Assert
      expect(readAsync).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledWith(FD);
      expect(readFile).toHaveBeenCalledWith(target);
    });
  });

  describe('Given a policy-bearing adapter, When fstat fails on the probe descriptor', () => {
    it('Then read closes the descriptor before the failure propagates', async () => {
      // Arrange
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockImplementation(() => {
        throw Object.assign(new Error('EIO: i/o error, fstat'), { code: 'EIO' });
      });
      const closeSync = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      let caught: unknown;
      try {
        await sut.read(target);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'filesystem',
        reason: 'EIO',
      });
      expect(closeSync).toHaveBeenCalledWith(FD);
    });
  });

  describe(
    'Given a policy-bearing adapter, When the fill loop stops short of size (shrunk) but the ' +
      'EOF-probe position would independently signal growth',
    () => {
      it('Then grewPastGate is never consulted — the && short-circuits — and the short read is served synchronously', async () => {
        // Arrange — `readSync` answers the fill loop's real positions honestly (4 real
        // bytes, then EOF), but would (wrongly, for this test) report growth if the
        // EOF-probe's distinguishing position (`size`) were ever reached.
        const shortContent = Buffer.from('data');
        const size = GATE;
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size });
        const readSync = vi.fn(
          (
            _fd: number,
            buf: NodeJS.ArrayBufferView,
            offset = 0,
            length = buf.byteLength,
            position: fs.ReadPosition | null = null,
          ): number => {
            const at = Number(position ?? 0);
            if (at === size) return 1;
            const remaining = shortContent.length - at;
            if (remaining <= 0) return 0;
            const toCopy = Math.min(length, remaining);
            const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
            shortContent.copy(view, offset, at, at + toCopy);
            return toCopy;
          },
        );
        const closeSync = vi.fn();
        const readFile = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile,
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: GATE,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.read(target);

        // Assert — `filled !== size` short-circuits the `&&` before `grewPastGate`
        // ever runs the EOF probe: only the two fill calls happen, and the short
        // read is served without falling back to `fsOps.readFile`.
        expect(result).toEqual(new Uint8Array(shortContent));
        expect(readSync).toHaveBeenCalledTimes(2);
        expect(readFile).not.toHaveBeenCalled();
      });
    },
  );

  describe(
    'Given a policy-bearing adapter, When the over-gate fill loop stops short of size (shrunk) ' +
      'but the EOF-probe position would independently signal growth',
    () => {
      it('Then grewPastGateAsync is never consulted — the && short-circuits — and the short read is served on the same fd', async () => {
        // Arrange — over-gate: fstat reports a size above `maxSyncReadBytes`, routing
        // through `finishOverGateRead`'s own fill loop (`readAsync`). Same shape as the
        // sync-arm row above: honest positions, but a probe-position trap.
        const shortContent = Buffer.from('abcde');
        const size = GATE + 12;
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size });
        const readAsync = vi.fn(
          async (
            _fd: number,
            buf: NodeJS.ArrayBufferView,
            offset: number,
            length: number,
            position: number,
          ): Promise<number> => {
            if (position === size) return 1;
            const remaining = shortContent.length - position;
            if (remaining <= 0) return 0;
            const toCopy = Math.min(length, remaining);
            const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
            shortContent.copy(view, offset, position, position + toCopy);
            return toCopy;
          },
        );
        const closeSync = vi.fn();
        const readFile = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile,
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: GATE,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.read(target);

        // Assert
        expect(result).toEqual(new Uint8Array(shortContent));
        expect(readAsync).toHaveBeenCalledTimes(2);
        expect(readFile).not.toHaveBeenCalled();
        expect(closeSync).toHaveBeenCalledWith(FD);
      });
    },
  );

  describe(
    'Given a policy-bearing adapter, When the over-gate fill loop needs a second read ' +
      '(a short first read)',
    () => {
      it('Then the second readAsync call requests exactly the remaining length, not size + filled', async () => {
        // Arrange — the async twin of the sync-arm row above: the fill loop's
        // second call must request exactly what's left, never `size + filled`.
        const size = GATE + 12;
        const firstChunk = 4;
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size });
        const readAsync = vi
          .fn()
          .mockResolvedValueOnce(firstChunk)
          .mockResolvedValueOnce(size - firstChunk);
        const closeSync = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync, fstatSync, readAsync, closeSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: GATE,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        await sut.read(target);

        // Assert
        expect(readAsync.mock.calls[1]?.[2]).toBe(firstChunk);
        expect(readAsync.mock.calls[1]?.[3]).toBe(size - firstChunk);
      });
    },
  );
});

describe('NodeFileSystem.readSlice — sync arm (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.bin';
  const FD = 11;
  const GATE = 8;

  describe('Given a policy-bearing adapter and a length at or under the gate', () => {
    describe('When readSlice is called', () => {
      it('Then readSync runs (fd, buf, 0, length, offset) and fsOps.open is not called', async () => {
        // Arrange
        const payload = Buffer.from([9, 8, 7, 6]);
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: 100 });
        const closeSync = vi.fn();
        const readSync = vi.fn(
          (_fd: number, dest: NodeJS.ArrayBufferView, offset = 0, length = dest.byteLength) => {
            const view = Buffer.from(dest.buffer, dest.byteOffset, dest.byteLength);
            payload.copy(view, offset, 0, Math.min(length, payload.length));
            return Math.min(length, payload.length);
          },
        );
        const asyncOpen = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: asyncOpen,
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: GATE,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.readSlice(target, 5, 4);

        // Assert
        expect(result).toEqual(new Uint8Array(payload));
        expect(readSync).toHaveBeenCalledWith(FD, expect.any(Buffer), 0, 4, 5);
        expect(asyncOpen).not.toHaveBeenCalled();
        expect(closeSync).toHaveBeenCalledWith(FD);
      });
    });
  });

  describe('Given a policy-bearing adapter and a length exactly at the gate', () => {
    describe('When readSlice is called', () => {
      it('Then readSync runs and fsOps.open is not called (the gate is inclusive)', async () => {
        // Arrange — `length === maxSyncReadBytes` must still take the sync fast
        // path; `length > max` → `length >= max` would wrongly divert this
        // exact-boundary length to the async handle open.
        const payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]); // GATE (8) bytes
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: 100 });
        const closeSync = vi.fn();
        const readSync = vi.fn(
          (_fd: number, dest: NodeJS.ArrayBufferView, offset = 0, length = dest.byteLength) => {
            const view = Buffer.from(dest.buffer, dest.byteOffset, dest.byteLength);
            payload.copy(view, offset, 0, Math.min(length, payload.length));
            return Math.min(length, payload.length);
          },
        );
        const asyncOpen = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: asyncOpen,
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: GATE,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.readSlice(target, 0, GATE);

        // Assert
        expect(result).toEqual(new Uint8Array(payload));
        expect(readSync).toHaveBeenCalledWith(FD, expect.any(Buffer), 0, GATE, 0);
        expect(asyncOpen).not.toHaveBeenCalled();
        expect(closeSync).toHaveBeenCalledWith(FD);
      });
    });
  });

  describe('Given a policy-bearing adapter and a length above the gate', () => {
    describe('When readSlice is called', () => {
      it('Then it falls back to the async handle open, and openSync is not called', async () => {
        // Arrange
        const openSync = vi.fn();
        const payload = Buffer.from([1, 2, 3, 4, 5]);
        const handle = {
          read: vi.fn().mockImplementation(async (buf: Buffer) => {
            payload.copy(buf);
            return { bytesRead: payload.length, buffer: buf };
          }),
          close: vi.fn().mockResolvedValue(undefined),
        };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: 4,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.readSlice(target, 0, 5);

        // Assert
        expect(result).toEqual(new Uint8Array(payload));
        expect(openSync).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a policy-bearing adapter and a non-regular file at or under the gate', () => {
    describe('When readSlice is called', () => {
      it('Then it closes the descriptor and falls back to the async handle open', async () => {
        // Arrange
        const openSync = vi.fn().mockReturnValue(FD);
        const fstatSync = vi.fn().mockReturnValue({ isFile: () => false, size: 0 });
        const closeSync = vi.fn();
        const payload = Buffer.from([4, 3, 2, 1]);
        const handle = {
          read: vi.fn().mockImplementation(async (buf: Buffer) => {
            payload.copy(buf);
            return { bytesRead: payload.length, buffer: buf };
          }),
          close: vi.fn().mockResolvedValue(undefined),
        };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo: SyncIoPolicy = {
          ops: fakeSyncFsOps({ openSync, fstatSync, closeSync }),
          budget: alwaysAdmit(),
          maxSyncReadBytes: GATE,
        };
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

        // Act
        const result = await sut.readSlice(target, 0, 4);

        // Assert
        expect(result).toEqual(new Uint8Array(payload));
        expect(closeSync).toHaveBeenCalledWith(FD);
      });
    });
  });
});

describe('NodeFileSystem.openWithNoFollow — sync handle arms (DI)', () => {
  const rootDir = '/root';
  const target = '/root/pack.pack';
  const FD = 21;

  describe('Given a policy-bearing adapter opening a read-mode handle', () => {
    describe('When the handle reads', () => {
      it('Then readSync runs on handle.fd under the budget and handle.read is not called', async () => {
        // Arrange
        const asyncRead = vi.fn();
        const handle = { fd: FD, read: asyncRead, close: vi.fn().mockResolvedValue(undefined) };
        const readSync = vi.fn().mockReturnValue(6);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'read');
        const buffer = new Uint8Array(6);

        // Act
        const bytesRead = await wrapped.read(buffer, 0, 6, 3);
        await wrapped.close();

        // Assert
        expect(bytesRead).toBe(6);
        expect(readSync).toHaveBeenCalledWith(FD, buffer, 0, 6, 3);
        expect(asyncRead).not.toHaveBeenCalled();
      });
    });

    describe('When the handle reads without an explicit position', () => {
      it('Then readSync receives null (?? default), not undefined', async () => {
        // Arrange
        const handle = { fd: FD, read: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
        const readSync = vi.fn().mockReturnValue(4);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'read');
        const buffer = new Uint8Array(4);

        // Act
        await wrapped.read(buffer, 0, 4);
        await wrapped.close();

        // Assert
        expect(readSync).toHaveBeenCalledWith(FD, buffer, 0, 4, null);
      });
    });

    describe('When the handle is statted', () => {
      it('Then fstatSync runs on handle.fd under the budget and handle.stat is not called', async () => {
        // Arrange
        const asyncStat = vi.fn();
        const handle = {
          fd: FD,
          read: vi.fn(),
          stat: asyncStat,
          close: vi.fn().mockResolvedValue(undefined),
        };
        const fstatSync = vi.fn().mockReturnValue(bigintFileStat);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ fstatSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'read');

        // Act
        await wrapped.stat();
        await wrapped.close();

        // Assert
        expect(fstatSync).toHaveBeenCalledWith(FD, { bigint: true });
        expect(asyncStat).not.toHaveBeenCalled();
      });
    });

    describe('When the underlying readSync throws', () => {
      it('Then the raw error surfaces unchanged (no mapErrno)', async () => {
        // Arrange
        const error = eacces();
        const handle = { fd: FD, read: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
        const readSync = vi.fn(() => {
          throw error;
        });
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'read');

        // Act
        let caught: unknown;
        try {
          await wrapped.read(new Uint8Array(4), 0, 4, 0);
        } catch (err) {
          caught = err;
        }
        await wrapped.close();

        // Assert — the SAME instance, not a `TsgitError` re-wrap.
        expect(caught).toBe(error);
      });
    });
  });

  describe('Given a policy-bearing adapter opening a write-mode handle', () => {
    describe('When the handle reads', () => {
      it('Then it stays async: handle.read runs and readSync is not called', async () => {
        // Arrange
        const asyncRead = vi.fn().mockResolvedValue({ bytesRead: 2, buffer: Buffer.alloc(2) });
        const handle = { fd: FD, read: asyncRead, close: vi.fn().mockResolvedValue(undefined) };
        const readSync = vi.fn();
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          open: vi.fn().mockResolvedValue(handle),
        });
        const syncIo = fakeSyncIoPolicy(fakeSyncFsOps({ readSync }));
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });
        const wrapped = await sut.openWithNoFollow(target, 'write');

        // Act
        await wrapped.read(new Uint8Array(2), 0, 2, 0);
        await wrapped.close();

        // Assert
        expect(asyncRead).toHaveBeenCalled();
        expect(readSync).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given no policy at all', () => {
    describe('When a read-mode handle reads', () => {
      it('Then it stays async', async () => {
        // Arrange
        const asyncRead = vi.fn().mockResolvedValue({ bytesRead: 1, buffer: Buffer.alloc(1) });
        const handle = { fd: FD, read: asyncRead, close: vi.fn().mockResolvedValue(undefined) };
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
          open: vi.fn().mockResolvedValue(handle),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });
        const wrapped = await sut.openWithNoFollow(target, 'read');

        // Act
        await wrapped.read(new Uint8Array(1), 0, 1, 0);
        await wrapped.close();

        // Assert
        expect(asyncRead).toHaveBeenCalled();
      });
    });
  });
});

describe('NodeFileSystem.read — async arm view vs copy (DI)', () => {
  const rootDir = '/root';
  const target = '/root/blob.bin';

  describe('Given fsOps.readFile resolves its own exact-fit buffer', () => {
    describe('When read is called (no policy)', () => {
      it('Then the result is a view over the same ArrayBuffer', async () => {
        // Arrange
        const content = Buffer.allocUnsafeSlow(4);
        content.set([1, 2, 3, 4]);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile: vi.fn().mockResolvedValue(content),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.read(target);

        // Assert
        expect(result.buffer).toBe(content.buffer);
      });
    });
  });

  describe('Given fsOps.readFile resolves an offset slice of a larger pool', () => {
    describe('When read is called (no policy)', () => {
      it('Then the result is a copy over a different ArrayBuffer', async () => {
        // Arrange — non-zero byteOffset: the shape a pooled `Buffer.allocUnsafe`
        // slice has when the pool already served earlier allocations.
        const pool = Buffer.allocUnsafeSlow(16);
        pool.set([9, 9, 9, 9], 4);
        const slice = pool.subarray(4, 8);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile: vi.fn().mockResolvedValue(slice),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.read(target);

        // Assert
        expect(result.buffer).not.toBe(pool.buffer);
        expect(result).toEqual(new Uint8Array([9, 9, 9, 9]));
      });
    });
  });

  describe('Given fsOps.readFile resolves a zero-offset slice shorter than its backing buffer', () => {
    describe('When read is called (no policy)', () => {
      it('Then the result is still a copy (byteLength differs from the backing buffer)', async () => {
        // Arrange — byteOffset is 0, but the ArrayBuffer is bigger than the
        // Buffer's own byteLength: not this Buffer's own exact-fit
        // allocation, so it must copy rather than alias the extra bytes.
        const pool = Buffer.allocUnsafeSlow(16);
        pool.set([5, 5, 5, 5], 0);
        const slice = pool.subarray(0, 4);
        const fsOps = fakeFsOps({
          realpath: vi.fn().mockImplementation(async (input: string) => input),
          readFile: vi.fn().mockResolvedValue(slice),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.read(target);

        // Assert
        expect(result.buffer).not.toBe(pool.buffer);
        expect(result).toEqual(new Uint8Array([5, 5, 5, 5]));
      });
    });
  });
});

describe('NodeFileSystem.tryReadUtf8 — sync arm above the gate (DI)', () => {
  const rootDir = '/root';
  const target = '/root/child.txt';
  const FD = 11;
  const GATE = 8;

  describe('Given a policy-bearing adapter and a file larger than the sync gate, When tryReadUtf8 runs', () => {
    it('Then the probe descriptor is closed exactly once and the pooled read serves the content', async () => {
      // Arrange
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: GATE + 1 });
      const readSync = vi.fn();
      const closeSync = vi.fn();
      const readFile = vi.fn().mockResolvedValue('over the gate');
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.tryReadUtf8(target);

      // Assert
      expect(result).toBe('over the gate');
      expect(readFile).toHaveBeenCalledWith(target, 'utf-8');
      expect(readSync).not.toHaveBeenCalled();
      expect(closeSync).toHaveBeenCalledTimes(1);
      expect(closeSync).toHaveBeenCalledWith(FD);
    });
  });

  describe('Given a policy-bearing adapter and a file under the sync gate, When tryReadUtf8 runs', () => {
    it('Then the sync read settles and fsOps.readFile is never called', async () => {
      // Arrange — a genuinely successful sync read (`bytes` defined) must settle
      // here; forcing `bytes === undefined` to always `true` would discard it
      // and wrongly fall back to the pooled async read every time.
      const content = Buffer.from('hi!', 'utf8');
      const openSync = vi.fn().mockReturnValue(FD);
      const fstatSync = vi.fn().mockReturnValue({ isFile: () => true, size: content.length });
      const readSync = syncReaderOf(content);
      const closeSync = vi.fn();
      const readFile = vi.fn();
      const fsOps = fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        readFile,
      });
      const syncIo: SyncIoPolicy = {
        ops: fakeSyncFsOps({ openSync, fstatSync, readSync, closeSync }),
        budget: alwaysAdmit(),
        maxSyncReadBytes: GATE,
      };
      const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps, syncIo });

      // Act
      const result = await sut.tryReadUtf8(target);

      // Assert
      expect(result).toBe(content.toString('utf8'));
      expect(readFile).not.toHaveBeenCalled();
    });
  });
});

describe('NodeFileSystem — utimeNow (DI)', () => {
  const rootDir = '/root';
  const target = '/root/object';
  const identityRealpath = () => vi.fn().mockImplementation(async (input: string) => input);

  describe('Given an injected fsOps whose lutimes rejects with EACCES', () => {
    describe('When utimeNow(file) is called', () => {
      it('Then the rejection carries the runFs-mapped code and data.path', async () => {
        // Arrange
        const fsOps = fakeFsOps({
          realpath: identityRealpath(),
          lutimes: vi.fn().mockRejectedValue(eacces()),
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.utimeNow?.(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(dataFor(caught, 'PERMISSION_DENIED').path).toBe(target);
      });
    });
  });

  describe('Given an injected fsOps', () => {
    describe('When utimeNow(file) is called', () => {
      it('Then lutimes is called once with the resolved real path and two equal Date instances, so a leaf swapped for a symlink is never followed', async () => {
        // Arrange
        const lutimes = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({ realpath: identityRealpath(), lutimes });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        await sut.utimeNow?.(target);

        // Assert
        expect(lutimes).toHaveBeenCalledTimes(1);
        const [path, atime, mtime] = lutimes.mock.calls[0] as [string, Date, Date];
        expect(path).toBe(target);
        expect(atime).toBeInstanceOf(Date);
        expect(atime).toBe(mtime);
      });
    });
  });

  describe('Given a symlink leaf', () => {
    describe('When utimeNow is called', () => {
      it('Then PERMISSION_DENIED and lutimes is never called', async () => {
        // Arrange
        const lutimes = vi.fn().mockResolvedValue(undefined);
        const fsOps = fakeFsOps({
          realpath: identityRealpath(),
          lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => true }),
          lutimes,
        });
        const sut = new NodeFileSystem(rootDir, { pathPolicy: posixPolicy, fsOps });

        // Act
        let caught: unknown;
        try {
          await sut.utimeNow?.(target);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as InstanceType<typeof TsgitError>).data.code).toBe('PERMISSION_DENIED');
        expect(lutimes).not.toHaveBeenCalled();
      });
    });
  });
});

describe('NodeFileSystem.writeExclusive — create-first, mkdir only on ENOENT (DI)', () => {
  const WRITE_EXCLUSIVE_FLAGS =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;

  const build = (overrides: Parameters<typeof fakeFsOps>[0]) =>
    new NodeFileSystem('/root', {
      pathPolicy: posixPolicy,
      fsOps: fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        ...overrides,
      }),
    });

  describe('Given the parent directory already exists', () => {
    describe('When writeExclusive is called', () => {
      it('Then the file is created in one call and mkdir is never called', async () => {
        // Arrange
        const writeFile = vi.fn().mockResolvedValue(undefined);
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const adapter = build({ writeFile, mkdir });
        const sut = adapter.writeExclusive.bind(adapter);

        // Act
        await sut('/root/.git/index.lock', new Uint8Array());

        // Assert
        expect(writeFile).toHaveBeenCalledTimes(1);
        expect(mkdir).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given the parent directory is missing (first create throws ENOENT)', () => {
    describe('When writeExclusive is called', () => {
      it('Then it retries in order: writeFile, mkdir of the parent, writeFile', async () => {
        // Arrange
        const calls: string[] = [];
        const writeFile = vi
          .fn()
          .mockImplementationOnce(() => {
            calls.push('writeFile');
            return Promise.reject(enoent());
          })
          .mockImplementationOnce(() => {
            calls.push('writeFile');
            return Promise.resolve(undefined);
          });
        const mkdir = vi.fn().mockImplementation(() => {
          calls.push('mkdir');
          return Promise.resolve(undefined);
        });
        const adapter = build({ writeFile, mkdir });
        const sut = adapter.writeExclusive.bind(adapter);

        // Act
        await sut('/root/.git/index.lock', new Uint8Array());

        // Assert
        expect(calls).toEqual(['writeFile', 'mkdir', 'writeFile']);
        expect(mkdir).toHaveBeenCalledWith('/root/.git', { recursive: true });
        expect(writeFile).toHaveBeenLastCalledWith('/root/.git/index.lock', new Uint8Array(), {
          flag: WRITE_EXCLUSIVE_FLAGS,
        });
      });
    });
  });

  describe('Given a non-ENOENT failure on the first create (EACCES)', () => {
    describe('When writeExclusive is called', () => {
      it('Then PERMISSION_DENIED propagates and mkdir is never called', async () => {
        // Arrange
        const writeFile = vi.fn().mockRejectedValue(eacces());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const adapter = build({ writeFile, mkdir });
        const sut = adapter.writeExclusive.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/.git/index.lock', new Uint8Array());
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'PERMISSION_DENIED');
        expect(mkdir).not.toHaveBeenCalled();
        expect(writeFile).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a second ENOENT persists after mkdir', () => {
    describe('When writeExclusive is called', () => {
      it('Then FILE_NOT_FOUND propagates after exactly one retry', async () => {
        // Arrange
        const writeFile = vi.fn().mockRejectedValue(enoent());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const adapter = build({ writeFile, mkdir });
        const sut = adapter.writeExclusive.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/.git/index.lock', new Uint8Array());
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'FILE_NOT_FOUND');
        expect(writeFile).toHaveBeenCalledTimes(2);
        expect(mkdir).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a file at the parent, reported as ENOENT then EEXIST by the parent mkdir', () => {
    describe('When writeExclusive is called', () => {
      it('Then it refuses NOT_A_DIRECTORY naming the requested path, not the resolved one', async () => {
        // Arrange
        const writeFile = vi.fn().mockRejectedValue(enoent());
        const mkdir = vi.fn().mockRejectedValue(eexist());
        const realpath = vi
          .fn()
          .mockImplementation(async (input: string) =>
            input.replace('/root/.git', '/root/real-git'),
          );
        const adapter = build({ writeFile, mkdir, realpath });
        const sut = adapter.writeExclusive.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/.git/objects/ab/cdef', new Uint8Array());
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(dataFor(caught, 'NOT_A_DIRECTORY').path).toBe('/root/.git/objects/ab/cdef');
        expect(mkdir).toHaveBeenCalledWith('/root/real-git/objects/ab', { recursive: true });
      });
    });
  });

  describe('Given the parent mkdir fails with EACCES after an ENOENT create', () => {
    describe('When writeExclusive is called', () => {
      it('Then PERMISSION_DENIED propagates unchanged', async () => {
        // Arrange
        const writeFile = vi.fn().mockRejectedValue(enoent());
        const mkdir = vi.fn().mockRejectedValue(eacces());
        const adapter = build({ writeFile, mkdir });
        const sut = adapter.writeExclusive.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/.git/objects/ab/cdef', new Uint8Array());
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(dataFor(caught, 'PERMISSION_DENIED').path).toBe('/root/.git/objects/ab/cdef');
      });
    });
  });
});

describe('NodeFileSystem.write / writeStream — open with a creation mode, stat the descriptor (DI)', () => {
  const WRITE_CREATE_FLAGS =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;

  const writtenStat = (size: number) => ({
    ctimeMs: BigInt(1),
    mtimeMs: BigInt(2),
    ctimeNs: BigInt(1_000_000),
    mtimeNs: BigInt(2_000_000),
    dev: BigInt(3),
    ino: BigInt(4),
    mode: BigInt(0o100644),
    uid: BigInt(5),
    gid: BigInt(6),
    size: BigInt(size),
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  });

  const fakeHandle = (size = 0) => ({
    writeFile: vi.fn().mockResolvedValue(undefined),
    write: vi.fn().mockImplementation(async (chunk: Uint8Array) => ({
      bytesWritten: chunk.length,
    })),
    stat: vi.fn().mockResolvedValue(writtenStat(size)),
    close: vi.fn().mockResolvedValue(undefined),
  });

  const build = (overrides: Parameters<typeof fakeFsOps>[0]) =>
    new NodeFileSystem('/root', {
      pathPolicy: posixPolicy,
      fsOps: fakeFsOps({
        realpath: vi.fn().mockImplementation(async (input: string) => input),
        ...overrides,
      }),
    });

  describe('Given the parent directory exists', () => {
    describe('When write is called without options', () => {
      it('Then open gets the default creation mode and mkdir is never called', async () => {
        // Arrange
        const open = vi.fn().mockResolvedValue(fakeHandle());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const adapter = build({ open, mkdir });
        const sut = adapter.write.bind(adapter);

        // Act
        await sut('/root/a.bin', new Uint8Array([1]));

        // Assert
        expect(open).toHaveBeenCalledExactlyOnceWith('/root/a.bin', WRITE_CREATE_FLAGS, 0o666);
        expect(mkdir).not.toHaveBeenCalled();
      });
    });

    describe('When write is called with an executable mode', () => {
      it('Then open gets that creation mode', async () => {
        // Arrange
        const open = vi.fn().mockResolvedValue(fakeHandle());
        const adapter = build({ open });
        const sut = adapter.write.bind(adapter);

        // Act
        await sut('/root/a.bin', new Uint8Array([1]), { mode: 0o777 });

        // Assert
        expect(open).toHaveBeenCalledExactlyOnceWith('/root/a.bin', WRITE_CREATE_FLAGS, 0o777);
      });
    });

    describe('When write is called', () => {
      it('Then the bytes go through the handle, the stat is read from it, and it is closed', async () => {
        // Arrange
        const handle = fakeHandle(3);
        const adapter = build({ open: vi.fn().mockResolvedValue(handle) });
        const sut = adapter.write.bind(adapter);
        const data = new Uint8Array([1, 2, 3]);

        // Act
        const result = await sut('/root/a.bin', data);

        // Assert
        expect(handle.writeFile).toHaveBeenCalledExactlyOnceWith(data);
        expect(handle.stat).toHaveBeenCalledExactlyOnceWith({ bigint: true });
        expect(handle.close).toHaveBeenCalledTimes(1);
        expect(result.size).toBe(3);
        expect(result.isFile).toBe(true);
        expect(result.mtimeNs).toBe(BigInt(2_000_000));
      });
    });

    describe('When the handle write fails', () => {
      it('Then the handle is still closed and the error propagates', async () => {
        // Arrange
        const handle = fakeHandle();
        handle.writeFile.mockRejectedValue(eacces());
        const adapter = build({ open: vi.fn().mockResolvedValue(handle) });
        const sut = adapter.write.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/a.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'PERMISSION_DENIED');
        expect(handle.close).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given the parent directory is missing (first open throws ENOENT)', () => {
    describe('When write is called', () => {
      it('Then it retries in order: open, mkdir of the parent, open', async () => {
        // Arrange
        const calls: string[] = [];
        const open = vi
          .fn()
          .mockImplementationOnce(() => {
            calls.push('open');
            return Promise.reject(enoent());
          })
          .mockImplementationOnce(() => {
            calls.push('open');
            return Promise.resolve(fakeHandle());
          });
        const mkdir = vi.fn().mockImplementation(() => {
          calls.push('mkdir');
          return Promise.resolve(undefined);
        });
        const adapter = build({ open, mkdir });
        const sut = adapter.write.bind(adapter);

        // Act
        await sut('/root/sub/a.bin', new Uint8Array([1]));

        // Assert
        expect(calls).toEqual(['open', 'mkdir', 'open']);
        expect(mkdir).toHaveBeenCalledWith('/root/sub', { recursive: true });
      });
    });

    describe('When the second open also throws ENOENT', () => {
      it('Then FILE_NOT_FOUND propagates after exactly one retry', async () => {
        // Arrange
        const open = vi.fn().mockRejectedValue(enoent());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const adapter = build({ open, mkdir });
        const sut = adapter.write.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/sub/a.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = dataFor(caught, 'FILE_NOT_FOUND');
        expect(data.path).toBe('/root/sub/a.bin');
        expect(open).toHaveBeenCalledTimes(2);
        expect(mkdir).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a regular file at the parent (first open throws ENOTDIR)', () => {
    describe('When write is called', () => {
      it('Then the parent mkdir decides the refusal and FILE_EXISTS propagates', async () => {
        // Arrange
        const open = vi.fn().mockRejectedValue(enotdir());
        const mkdir = vi.fn().mockRejectedValue(eexist());
        const adapter = build({ open, mkdir });
        const sut = adapter.write.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/file/a.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(dataFor(caught, 'FILE_EXISTS').path).toBe('/root/file/a.bin');
        expect(mkdir).toHaveBeenCalledWith('/root/file', { recursive: true });
        expect(open).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a non-ENOENT failure on the first open (EACCES)', () => {
    describe('When write is called', () => {
      it('Then PERMISSION_DENIED propagates and mkdir is never called', async () => {
        // Arrange
        const open = vi.fn().mockRejectedValue(eacces());
        const mkdir = vi.fn().mockResolvedValue(undefined);
        const adapter = build({ open, mkdir });
        const sut = adapter.write.bind(adapter);

        // Act
        let caught: unknown;
        try {
          await sut('/root/a.bin', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'PERMISSION_DENIED');
        expect(mkdir).not.toHaveBeenCalled();
        expect(open).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a source of three chunks', () => {
    describe('When writeStream is called with a mode', () => {
      it('Then the chunks are written in order and the written stat is returned', async () => {
        // Arrange
        const handle = fakeHandle(6);
        const open = vi.fn().mockResolvedValue(handle);
        const adapter = build({ open });
        const sut = adapter.writeStream.bind(adapter);
        const chunks = [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])];
        async function* source() {
          yield* chunks;
        }

        // Act
        const result = await sut('/root/a.bin', source(), { mode: 0o777 });

        // Assert
        expect(open).toHaveBeenCalledExactlyOnceWith('/root/a.bin', WRITE_CREATE_FLAGS, 0o777);
        expect(handle.write.mock.calls.map(([chunk]) => chunk)).toEqual(chunks);
        expect(handle.close).toHaveBeenCalledTimes(1);
        expect(result.size).toBe(6);
        expect(result.isFile).toBe(true);
      });
    });

    describe('When the handle writes a chunk partially', () => {
      it('Then the remainder is written until the chunk is complete', async () => {
        // Arrange
        const handle = fakeHandle(4);
        handle.write
          .mockResolvedValueOnce({ bytesWritten: 1 })
          .mockResolvedValueOnce({ bytesWritten: 3 });
        const adapter = build({ open: vi.fn().mockResolvedValue(handle) });
        const sut = adapter.writeStream.bind(adapter);
        async function* source() {
          yield new Uint8Array([1, 2, 3, 4]);
        }

        // Act
        await sut('/root/a.bin', source());

        // Assert
        expect(handle.write.mock.calls.map(([chunk]) => Array.from(chunk as Uint8Array))).toEqual([
          [1, 2, 3, 4],
          [2, 3, 4],
        ]);
      });
    });

    describe('When the source throws mid-stream', () => {
      it('Then the handle is closed and the error propagates', async () => {
        // Arrange
        const handle = fakeHandle();
        const adapter = build({ open: vi.fn().mockResolvedValue(handle) });
        const sut = adapter.writeStream.bind(adapter);
        async function* source(): AsyncGenerator<Uint8Array> {
          yield new Uint8Array([1]);
          throw eacces();
        }

        // Act
        let caught: unknown;
        try {
          await sut('/root/a.bin', source());
        } catch (err) {
          caught = err;
        }

        // Assert
        dataFor(caught, 'PERMISSION_DENIED');
        expect(handle.close).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('NodeFileSystem — holdsRawBytes follows the path policy (DI)', () => {
  describe.each([
    { platform: 'POSIX', pathPolicy: posixPolicy, rootDir: '/root', expected: true },
    { platform: 'Apple', pathPolicy: utf8NamesPolicy, rootDir: '/root', expected: false },
    { platform: 'Windows', pathPolicy: windowsPolicy, rootDir: 'C:\\root', expected: false },
  ])('Given the $platform path policy', ({ pathPolicy, rootDir, expected }) => {
    describe('When holdsRawBytes is read', () => {
      it(`Then it is ${expected}`, () => {
        // Arrange
        const sut = new NodeFileSystem(rootDir, { pathPolicy, fsOps: fakeFsOps() });

        // Act
        const result = sut.holdsRawBytes;

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('NodeFileSystem — a write path holding a byte that is not UTF-8 (DI)', () => {
  const ROOT = '/root';
  const PLAIN = `${ROOT}/plain`;
  const ESCAPED = `${ROOT}/w\uDCE9`;
  const REPLACED = `${ROOT}/w\uFFFD`;
  const BYTES = new Uint8Array([1]);
  const REFUSAL = {
    code: 'UNSUPPORTED_OPERATION',
    operation: 'filesystem',
    reason: 'the path holds a byte that is not UTF-8',
  };

  async function* chunks(): AsyncGenerator<Uint8Array> {
    yield BYTES;
  }

  /** Every operation succeeds on a plain file and is recorded. */
  const recordingOps = (): FsOperations =>
    fakeFsOps({
      realpath: vi.fn().mockImplementation(async (input: string) => input),
      lstat: vi.fn().mockResolvedValue(entry('file', 1)),
      open: vi.fn().mockImplementation(async () => fakeWriteHandle()),
      appendFile: vi.fn().mockResolvedValue(undefined),
    });

  const calledOperations = (fsOps: FsOperations): ReadonlyArray<string> =>
    Object.entries(fsOps)
      .filter(([, operation]) => vi.mocked(operation).mock.calls.length > 0)
      .map(([name]) => name);

  interface WriteSurface {
    readonly surface: string;
    readonly operation: keyof FsOperations;
    readonly run: (sut: NodeFileSystem, path: string) => Promise<unknown>;
  }

  const RENAME_TO: WriteSurface = {
    surface: 'rename to',
    operation: 'rename',
    run: (sut, path) => sut.rename(PLAIN, path),
  };

  const SINGLE_PATH_SURFACES: ReadonlyArray<WriteSurface> = [
    { surface: 'write', operation: 'open', run: (sut, path) => sut.write(path, BYTES) },
    {
      surface: 'writeStream',
      operation: 'open',
      run: (sut, path) => sut.writeStream(path, chunks()),
    },
    { surface: 'writeUtf8', operation: 'writeFile', run: (sut, path) => sut.writeUtf8(path, 'x') },
    {
      surface: 'writeExclusive',
      operation: 'writeFile',
      run: (sut, path) => sut.writeExclusive(path, BYTES),
    },
    { surface: 'append', operation: 'appendFile', run: (sut, path) => sut.append(path, BYTES) },
    { surface: 'mkdir', operation: 'mkdir', run: (sut, path) => sut.mkdir(path) },
    { surface: 'rename from', operation: 'rename', run: (sut, path) => sut.rename(path, PLAIN) },
    {
      surface: 'symlink path',
      operation: 'symlink',
      run: (sut, path) => sut.symlink('target', path),
    },
    { surface: 'chmod', operation: 'chmod', run: (sut, path) => sut.chmod(path, 0o755) },
    { surface: 'rm', operation: 'rm', run: (sut, path) => sut.rm(path) },
    { surface: 'rmdir', operation: 'rmdir', run: (sut, path) => sut.rmdir(path) },
    { surface: 'rmRecursive', operation: 'rm', run: (sut, path) => sut.rmRecursive(path) },
    { surface: 'utimeNow', operation: 'lutimes', run: (sut, path) => sut.utimeNow(path) },
    {
      surface: 'openWithNoFollow to write',
      operation: 'open',
      run: (sut, path) => sut.openWithNoFollow(path, 'write'),
    },
  ];

  const SURFACES: ReadonlyArray<WriteSurface> = [...SINGLE_PATH_SURFACES, RENAME_TO];

  describe('Given a host whose file names are UTF-8 only', () => {
    describe('When a write surface takes an escaped path', () => {
      it.each(SINGLE_PATH_SURFACES)(
        'Then $surface refuses before any operation',
        async ({ run }) => {
          // Arrange
          const fsOps = recordingOps();
          const sut = new NodeFileSystem(ROOT, { pathPolicy: utf8NamesPolicy, fsOps });

          // Act
          let caught: unknown;
          try {
            await run(sut, ESCAPED);
            expect.unreachable();
          } catch (err) {
            caught = err;
          }

          // Assert
          expect((caught as TsgitError).data).toStrictEqual(REFUSAL);
          expect(calledOperations(fsOps)).toStrictEqual([]);
        },
      );
    });

    describe('When rename takes an escaped destination', () => {
      it('Then it refuses after resolving the source only', async () => {
        // Arrange
        const fsOps = recordingOps();
        const sut = new NodeFileSystem(ROOT, { pathPolicy: utf8NamesPolicy, fsOps });

        // Act
        let caught: unknown;
        try {
          await RENAME_TO.run(sut, ESCAPED);
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toStrictEqual(REFUSAL);
        expect(calledOperations(fsOps)).toStrictEqual(['realpath']);
      });
    });

    describe('When a write surface takes a path with no escape', () => {
      it.each(
        SURFACES.flatMap((row) => [
          { ...row, kind: 'a plain path', path: `${ROOT}/w` },
          { ...row, kind: 'a real U+FFFD path', path: REPLACED },
        ]),
      )('Then $surface hands $kind to the operation', async ({ operation, run, path }) => {
        // Arrange
        const fsOps = recordingOps();
        const sut = new NodeFileSystem(ROOT, { pathPolicy: utf8NamesPolicy, fsOps });

        // Act
        await run(sut, path);

        // Assert
        expect(vi.mocked(fsOps[operation]).mock.calls.flat()).toContain(path);
      });
    });

    describe('When symlink takes an escaped target', () => {
      it('Then the target reaches the operation as it is', async () => {
        // Arrange
        const fsOps = recordingOps();
        const sut = new NodeFileSystem(ROOT, { pathPolicy: utf8NamesPolicy, fsOps });

        // Act
        await sut.symlink('w\uDCE9', PLAIN);

        // Assert
        expect(fsOps.symlink).toHaveBeenCalledWith('w\uDCE9', PLAIN);
      });
    });
  });

  describe('Given a host whose file names hold any byte', () => {
    describe('When a write surface takes an escaped path', () => {
      it.each(SURFACES)('Then $surface hands it to the operation', async ({ operation, run }) => {
        // Arrange
        const fsOps = recordingOps();
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        await run(sut, ESCAPED);

        // Assert
        expect(vi.mocked(fsOps[operation]).mock.calls.flat()).toContain(ESCAPED);
      });
    });
  });
});

describe('NodeFileSystem — a listing that may have lost the bytes of a name (DI)', () => {
  const ROOT = '/root';
  const DIR = `${ROOT}/dir`;
  const RAW_NAME = Buffer.from([0x66, 0xe9]);
  const REPLACEMENT_NAME = Buffer.from([0xef, 0xbf, 0xbd]);
  const LOST_LISTING = [listed('f\uFFFD'), listed('\uFFFD'), listed('gone')];
  const EXACT_LISTING = [listed(RAW_NAME), listed(REPLACEMENT_NAME)];
  const fileNamed = (name: string) => ({
    name,
    isFile: true,
    isDirectory: false,
    isSymbolicLink: false,
  });

  async function* streamOf(entries: ReadonlyArray<ReturnType<typeof listed>>) {
    yield* entries;
  }

  const statOf = async (input: string) =>
    input === DIR ? entry('directory', 1) : entry('file', 2);

  const directoryOps = (overrides: Partial<FsOperations>): FsOperations =>
    fakeFsOps({
      realpath: vi.fn().mockImplementation(async (input: string) => input),
      lstat: vi.fn().mockImplementation(statOf),
      stat: vi.fn().mockImplementation(statOf),
      ...overrides,
    });

  describe('Given a first listing with a name that holds U+FFFD', () => {
    describe('When readdir lists the directory', () => {
      it('Then the result is the listing asked again as bytes, whole', async () => {
        // Arrange
        const readdir = vi
          .fn()
          .mockResolvedValueOnce(LOST_LISTING)
          .mockResolvedValueOnce(EXACT_LISTING);
        const fsOps = directoryOps({ readdir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdir(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(readdir.mock.calls).toStrictEqual([
          [DIR, { withFileTypes: true }],
          [DIR, { withFileTypes: true, encoding: 'buffer' }],
        ]);
      });
    });

    describe('When readdirInOsOrder lists the directory', () => {
      it('Then the result is the second directory stream, in its own order', async () => {
        // Arrange
        const opendir = vi
          .fn()
          .mockResolvedValueOnce(streamOf(LOST_LISTING))
          .mockResolvedValueOnce(
            streamOf([listed(Buffer.from('z')), listed(RAW_NAME), listed(Buffer.from('a'))]),
          );
        const readdir = vi.fn().mockResolvedValue(EXACT_LISTING);
        const fsOps = directoryOps({ opendir, readdir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdirInOsOrder(DIR);

        // Assert
        expect(result.map(({ name }) => name)).toStrictEqual(['z', 'f\uDCE9', 'a']);
        expect(opendir.mock.calls).toStrictEqual([
          [DIR],
          [DIR, { encoding: 'buffer', bufferSize: 32 }],
        ]);
        expect(readdir).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a runtime whose byte listing answers bare names', () => {
    const lstatKinds = (kinds: Readonly<Record<string, 'directory' | 'file' | 'symlink'>>) =>
      vi.fn().mockImplementation(async (input: string) => {
        const kind = kinds[input] ?? 'directory';
        return { ...entry(kind, 1), isFile: () => kind === 'file' };
      });

    describe('When readdir lists the directory', () => {
      it('Then each name gets its own kind from lstat', async () => {
        // Arrange
        const readdir = vi
          .fn()
          .mockResolvedValueOnce(LOST_LISTING)
          .mockResolvedValueOnce([RAW_NAME, REPLACEMENT_NAME, Buffer.from('l')]);
        const lstat = lstatKinds({
          [`${DIR}/f\uDCE9`]: 'file',
          [`${DIR}/\uFFFD`]: 'directory',
          [`${DIR}/l`]: 'symlink',
        });
        const fsOps = directoryOps({ readdir, lstat });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdir(DIR);

        // Assert
        expect(result).toStrictEqual([
          fileNamed('f\uDCE9'),
          { name: '\uFFFD', isFile: false, isDirectory: true, isSymbolicLink: false },
          { name: 'l', isFile: false, isDirectory: false, isSymbolicLink: true },
        ]);
      });
    });
  });

  describe('Given a runtime whose directory stream does not name its entries by bytes', () => {
    describe('When readdirInOsOrder lists the directory', () => {
      it.each([
        { answer: 'text names', second: [listed('f\uFFFD'), listed('\uFFFD')] },
        { answer: 'one text name among bytes', second: [listed(RAW_NAME), listed('\uFFFD')] },
        { answer: 'bare names', second: [RAW_NAME, REPLACEMENT_NAME] },
      ])('Then $answer give way to the byte listing of readdir', async ({ second }) => {
        // Arrange
        const opendir = vi
          .fn()
          .mockResolvedValueOnce(streamOf(LOST_LISTING))
          .mockResolvedValueOnce(streamOf(second as ReadonlyArray<ReturnType<typeof listed>>));
        const readdir = vi.fn().mockResolvedValue(EXACT_LISTING);
        const fsOps = directoryOps({ opendir, readdir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdirInOsOrder(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(readdir.mock.calls).toStrictEqual([
          [DIR, { withFileTypes: true, encoding: 'buffer' }],
        ]);
      });
    });
  });

  describe('Given a listing with no U+FFFD', () => {
    describe('When readdir lists the directory', () => {
      it('Then it is one call, with no encoding', async () => {
        // Arrange
        const readdir = vi.fn().mockResolvedValue([listed('plain'), listed('\u00E9')]);
        const fsOps = directoryOps({ readdir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdir(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('plain'), fileNamed('\u00E9')]);
        expect(readdir.mock.calls).toStrictEqual([[DIR, { withFileTypes: true }]]);
      });
    });

    describe('When readdirInOsOrder lists the directory', () => {
      it('Then it is one directory stream, with no encoding', async () => {
        // Arrange
        const opendir = vi.fn().mockResolvedValue(streamOf([listed('z'), listed('a')]));
        const fsOps = directoryOps({ opendir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdirInOsOrder(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('z'), fileNamed('a')]);
        expect(opendir.mock.calls).toStrictEqual([[DIR]]);
      });
    });
  });

  const SURFACES = [
    { surface: 'readdir', run: (sut: NodeFileSystem) => sut.readdir(DIR) },
    { surface: 'readdirInOsOrder', run: (sut: NodeFileSystem) => sut.readdirInOsOrder(DIR) },
    { surface: 'rmRecursive', run: (sut: NodeFileSystem) => sut.rmRecursive(DIR) },
  ];

  /** Each listing fails in turn, by either call, with the next of `errnos`. */
  const failingListings = (...errnos: ReadonlyArray<string>) => {
    const failing = () => {
      const listing = vi.fn();
      for (const errno of errnos) listing.mockRejectedValueOnce(errnoOf(errno));
      return listing;
    };
    return { readdir: failing(), opendir: failing() };
  };

  const dataOf = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
    } catch (error) {
      return (error as TsgitError).data;
    }
    return expect.unreachable();
  };

  describe('Given a second listing the directory refuses', () => {
    describe('When a listing surface asks again', () => {
      it.each(SURFACES)('Then $surface maps EACCES as for a first listing', async ({ run }) => {
        // Arrange
        const fsOps = directoryOps(failingListings('ENOENT', 'EACCES'));
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => run(sut));

        // Assert
        expect(result).toStrictEqual({ code: 'PERMISSION_DENIED', path: DIR });
      });
    });
  });

  describe('Given a directory that stands although neither listing finds a name of it', () => {
    describe('When a listing surface lists it', () => {
      it.each(SURFACES)('Then $surface does not answer that it is absent', async ({ run }) => {
        // Arrange
        const fsOps = directoryOps(failingListings('ENOENT', 'ENOENT'));
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => run(sut));

        // Assert
        expect(result).toStrictEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'filesystem',
          reason: 'the directory holds a name that cannot be listed',
        });
      });
    });

    describe('When it is listed through a symbolic link', () => {
      it('Then the listing does not answer that it is absent', async () => {
        // Arrange
        const fsOps = directoryOps({
          ...failingListings('ENOENT', 'ENOENT'),
          lstat: vi.fn().mockResolvedValue(entry('symlink', 1)),
          stat: vi.fn().mockResolvedValue(entry('directory', 1)),
        });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => sut.readdir(DIR));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      });
    });

    describe('When a file has taken its place since', () => {
      it('Then the listing answers that it is absent', async () => {
        // Arrange
        const fsOps = directoryOps({
          ...failingListings('ENOENT', 'ENOENT'),
          stat: vi.fn().mockResolvedValue(entry('file', 1)),
        });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => sut.readdir(DIR));

        // Assert
        expect(result).toMatchObject({ code: 'FILE_NOT_FOUND' });
      });
    });

    describe('When its path holds a byte that is not UTF-8', () => {
      it('Then its one listing does not answer that it is absent', async () => {
        // Arrange
        const raw = `${DIR}\uDCE9`;
        const fsOps = directoryOps({
          ...failingListings('ENOENT'),
          stat: vi.fn().mockResolvedValue(entry('directory', 1)),
        });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => sut.readdir(raw));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      });
    });
  });

  describe('Given a directory that is absent', () => {
    describe('When a listing surface lists it', () => {
      it.each(SURFACES.filter(({ surface }) => surface !== 'rmRecursive'))(
        'Then $surface answers FILE_NOT_FOUND',
        async ({ run }) => {
          // Arrange
          const fsOps = directoryOps({
            ...failingListings('ENOENT', 'ENOENT'),
            stat: vi.fn().mockRejectedValue(errnoOf('ENOENT')),
          });
          const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

          // Act
          const result = await dataOf(() => run(sut));

          // Assert
          expect(result).toStrictEqual({ code: 'FILE_NOT_FOUND', path: DIR });
        },
      );
    });

    describe('When what stands there is a link to nothing', () => {
      it('Then readdir answers FILE_NOT_FOUND', async () => {
        // Arrange
        const fsOps = directoryOps({
          ...failingListings('ENOENT', 'ENOENT'),
          lstat: vi.fn().mockResolvedValue(entry('symlink', 1)),
          stat: vi.fn().mockRejectedValue(errnoOf('ENOENT')),
        });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => sut.readdir(DIR));

        // Assert
        expect(result).toStrictEqual({ code: 'FILE_NOT_FOUND', path: DIR });
      });
    });
  });

  describe('Given a text listing that fails because the U+FFFD spelling of a name is too long', () => {
    describe('When readdir lists the directory', () => {
      it('Then the result is the listing asked again as bytes', async () => {
        // Arrange
        const readdir = vi
          .fn()
          .mockRejectedValueOnce(errnoOf('ENAMETOOLONG'))
          .mockResolvedValueOnce(EXACT_LISTING);
        const lstat = vi.fn();
        const fsOps = directoryOps({ readdir, lstat });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdir(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(lstat).not.toHaveBeenCalled();
      });
    });

    describe('When readdirInOsOrder lists the directory', () => {
      it('Then the result is the second directory stream', async () => {
        // Arrange
        const opendir = vi
          .fn()
          .mockRejectedValueOnce(errnoOf('ENAMETOOLONG'))
          .mockResolvedValueOnce(streamOf(EXACT_LISTING));
        const fsOps = directoryOps({ opendir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdirInOsOrder(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
      });
    });
  });

  describe('Given a directory whose own path is too long', () => {
    describe('When a listing surface lists it', () => {
      it.each(SURFACES)('Then $surface answers PATH_TOO_LONG', async ({ run }) => {
        // Arrange
        const fsOps = directoryOps(failingListings('ENAMETOOLONG', 'ENAMETOOLONG'));
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await dataOf(() => run(sut));

        // Assert
        expect(result).toStrictEqual({ code: 'PATH_TOO_LONG', path: DIR });
      });
    });
  });

  describe('Given a file system that reports no entry kind, where a text listing fails on a lost name', () => {
    async function* failingStream() {
      yield listed('plain');
      throw errnoOf('ENOENT');
    }

    describe('When readdir lists the directory', () => {
      it('Then the result is the listing asked again as bytes', async () => {
        // Arrange
        const readdir = vi
          .fn()
          .mockRejectedValueOnce(errnoOf('ENOENT'))
          .mockResolvedValueOnce(EXACT_LISTING);
        const fsOps = directoryOps({ readdir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdir(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(readdir.mock.calls).toStrictEqual([
          [DIR, { withFileTypes: true }],
          [DIR, { withFileTypes: true, encoding: 'buffer' }],
        ]);
      });
    });

    describe('When readdirInOsOrder lists the directory', () => {
      it('Then the result is the second directory stream, whole', async () => {
        // Arrange
        const opendir = vi
          .fn()
          .mockResolvedValueOnce(failingStream())
          .mockResolvedValueOnce(streamOf(EXACT_LISTING));
        const fsOps = directoryOps({ opendir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdirInOsOrder(DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(opendir.mock.calls).toStrictEqual([
          [DIR],
          [DIR, { encoding: 'buffer', bufferSize: 32 }],
        ]);
      });
    });
  });

  describe('Given a text listing that fails for another reason', () => {
    describe.each([
      { surface: 'readdir', run: (sut: NodeFileSystem) => sut.readdir(DIR) },
      { surface: 'readdirInOsOrder', run: (sut: NodeFileSystem) => sut.readdirInOsOrder(DIR) },
    ])('When $surface lists the directory', ({ run }) => {
      it('Then it is refused without a second call', async () => {
        // Arrange
        const listing = vi.fn().mockRejectedValue(errnoOf('EACCES'));
        const fsOps = directoryOps({ readdir: listing, opendir: listing });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        let caught: unknown;
        try {
          await run(sut);
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toStrictEqual({ code: 'PERMISSION_DENIED', path: DIR });
        expect(listing).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a directory whose own path holds a byte that is not UTF-8', () => {
    const RAW_DIR = `${ROOT}/d\uDCE9`;
    const rawDirectoryOps = (overrides: Partial<FsOperations>): FsOperations =>
      directoryOps({
        lstat: vi
          .fn()
          .mockImplementation(async (input: string) =>
            input === RAW_DIR ? entry('directory', 1) : entry('file', 2),
          ),
        ...overrides,
      });

    describe('When readdir lists it', () => {
      it('Then it is asked once, as bytes', async () => {
        // Arrange
        const readdir = vi.fn().mockResolvedValue(EXACT_LISTING);
        const fsOps = rawDirectoryOps({ readdir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdir(RAW_DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(readdir.mock.calls).toStrictEqual([
          [RAW_DIR, { withFileTypes: true, encoding: 'buffer' }],
        ]);
      });
    });

    describe('When readdirInOsOrder lists it', () => {
      it('Then it is asked once, as bytes', async () => {
        // Arrange
        const opendir = vi.fn().mockResolvedValue(streamOf(EXACT_LISTING));
        const fsOps = rawDirectoryOps({ opendir });
        const sut = new NodeFileSystem(ROOT, { pathPolicy: posixPolicy, fsOps });

        // Act
        const result = await sut.readdirInOsOrder(RAW_DIR);

        // Assert
        expect(result).toStrictEqual([fileNamed('f\uDCE9'), fileNamed('\uFFFD')]);
        expect(opendir.mock.calls).toStrictEqual([
          [RAW_DIR, { encoding: 'buffer', bufferSize: 32 }],
        ]);
      });
    });
  });
});
