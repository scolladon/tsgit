import type { Dirent, Stats } from 'node:fs';
import * as fsSync from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FsOperations } from '../../../../src/adapters/node/fs-operations.js';
import { realSyncFsOps } from '../../../../src/adapters/node/fs-operations.js';
import type { NodeFileSystemOptions } from '../../../../src/adapters/node/node-file-system.js';
import {
  isCreationLeafSymlink,
  isErrnoException,
  isWindowsSymlinkRefusal,
  mapConcurrent,
  mapErrno,
  mapStat,
  NodeFileSystem,
  nonBlockFlag,
  pathContains,
  realpathNearestExisting,
  runFs,
  toAbsolute,
} from '../../../../src/adapters/node/node-file-system.js';
import { posixPolicy, windowsPolicy } from '../../../../src/adapters/node/path-policy.js';
import type { SyncIoPolicy } from '../../../../src/adapters/node/sync-io-budget.js';
import {
  createSyncIoPolicy,
  createTurnBudget,
} from '../../../../src/adapters/node/sync-io-budget.js';
import { TsgitError } from '../../../../src/domain/index.js';
import type { FileSystemContractEnv } from '../../ports/file-system.contract.js';
import { fileSystemContractTests } from '../../ports/file-system.contract.js';

const WINDOWS_PLATFORM = 'win32';

/**
 * A synthetic `FsOperations` for `removeTree` concurrency-boundary tests:
 * `lstat`/`readdir` respond deterministically (no real disk I/O, so no
 * OS-scheduling jitter) — `root` is a directory with `width` regular-file
 * children; every other path is a leaf file. `rm` is instrumented to count
 * in-flight calls, gated on a resolved-next-tick promise so a full worker
 * burst is observable before any of them settle.
 */
function fakeRemoveTreeFsOps(
  root: string,
  width: number,
): { readonly fsOps: FsOperations; readonly getMaxInFlight: () => number } {
  let inFlight = 0;
  let maxInFlight = 0;
  const dirStat = { isDirectory: () => true, isSymbolicLink: () => false } as Stats;
  const fileStat = { isDirectory: () => false, isSymbolicLink: () => false } as Stats;
  const entries = Array.from(
    { length: width },
    (_unused, i) =>
      ({
        name: `f${i}.txt`,
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      }) as Dirent,
  );
  const fsOps: FsOperations = {
    ...fsPromises,
    lstat: (async (path: string) => (path === root ? dirStat : fileStat)) as FsOperations['lstat'],
    readdir: (async (path: string) =>
      path === root ? entries : []) as unknown as FsOperations['readdir'],
    // The synthetic children (`f0.txt`, …) are never actually written to
    // disk — only the (real, mkdtemp'd) root and this fake's own responses
    // stand in for them — so this resolves without touching real fs.
    rm: async () => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await Promise.resolve();
      inFlight -= 1;
    },
  };
  return { fsOps, getMaxInFlight: () => maxInFlight };
}

/**
 * Builds a throwaway root and sibling directory and returns the
 * `FileSystemContractEnv` the shared port contract suite drives, backed by
 * a `NodeFileSystem` constructed with `options` — `{}` runs the async path,
 * `{ syncIo: createSyncIoPolicy() }` runs the sync fast path, so both arms
 * of the port's refusal matrix are proven identical.
 */
async function buildContractEnv(
  options: NodeFileSystemOptions = {},
): Promise<FileSystemContractEnv> {
  const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-'));
  // macOS os.tmpdir() returns /var/... which is a symlink to /private/var/...
  // Resolve once so the stored rootDir matches realpath output on all platforms.
  const rootDir = await fsPromises.realpath(tempRoot);
  const siblingDir = `${rootDir}-evil`;
  await fsPromises.mkdir(siblingDir, { recursive: true });
  await fsPromises.writeFile(nodePath.join(siblingDir, 'file.txt'), '');
  const existingFile = nodePath.join(rootDir, 'existing.txt');
  await fsPromises.writeFile(existingFile, Buffer.from([1, 2, 3]));

  const fs = new NodeFileSystem(rootDir, options);

  return {
    fs,
    rootDir,
    getRootDirSibling: async () => nodePath.join(siblingDir, 'file.txt'),
    getExistingInRoot: async () => existingFile,
    ...(options.syncIo === undefined ? { syncProbe: 'declined' as const } : {}),
    symlinkReadEscape: {
      create: async () => {
        const escapeTarget = nodePath.join(siblingDir, 'escape-read-target.txt');
        await fsPromises.writeFile(escapeTarget, Buffer.from('escape-read'));
        const link = nodePath.join(rootDir, 'escape-read-link');
        await fsPromises.symlink(escapeTarget, link);
        return link;
      },
      expected: 'allowed' as const,
    },
    // The segment refusal codes are pinned on POSIX hosts only: Windows reports a file used
    // as a directory as ENOENT or EINVAL rather than ENOTDIR, and its reparse-point loops
    // do not surface ELOOP on every surface.
    ...(process.platform === WINDOWS_PLATFORM ? {} : { segmentRefusals: 'pinned' as const }),
    createBackdatedFile: async (path: string) => {
      await fsPromises.writeFile(path, Buffer.from([1]));
      const backdated = new Date('2001-01-01');
      await fsPromises.utimes(path, backdated, backdated);
    },
    cleanup: async () => {
      await fsPromises.rm(rootDir, { recursive: true, force: true });
      await fsPromises.rm(siblingDir, { recursive: true, force: true });
    },
  };
}

/** A policy whose clock outruns the budget at every reading. */
const spentSyncIoPolicy = (): SyncIoPolicy => {
  let now = 0;
  const clock = (): number => {
    now += 2;
    return now;
  };
  return { ...createSyncIoPolicy(), budget: createTurnBudget(1, clock) };
};

describe('NodeFileSystem', () => {
  fileSystemContractTests(() => buildContractEnv());

  describe('NodeFileSystem with the sync fast path', () => {
    fileSystemContractTests(() => buildContractEnv({ syncIo: createSyncIoPolicy() }));
  });

  describe('NodeFileSystem with a sync budget spent at every reading', () => {
    fileSystemContractTests(() => buildContractEnv({ syncIo: spentSyncIoPolicy() }));
  });

  describe('node-specific behaviors', () => {
    const makeFs = async (): Promise<{
      readonly fs: NodeFileSystem;
      readonly rootDir: string;
      readonly siblingDir: string;
      readonly cleanup: () => Promise<void>;
    }> => {
      const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-'));
      const rootDir = await fsPromises.realpath(tempRoot);
      const siblingDir = `${rootDir}-sibling`;
      await fsPromises.mkdir(siblingDir, { recursive: true });
      const fs = new NodeFileSystem(rootDir);
      return {
        fs,
        rootDir,
        siblingDir,
        cleanup: async () => {
          await fsPromises.rm(rootDir, { recursive: true, force: true });
          await fsPromises.rm(siblingDir, { recursive: true, force: true });
        },
      };
    };

    describe('Given symlink in root pointing outside root', () => {
      describe('When reading through it', () => {
        it('Then it follows the symlink (read-side containment is lexical, git parity)', async () => {
          // Arrange — the link itself is lexically inside root; only its
          // target escapes. Read-side containment no longer realpaths the
          // leaf, so the escape is admitted (matches git's own behaviour).
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const escapeTarget = nodePath.join(siblingDir, 'secret.txt');
          await fsPromises.writeFile(escapeTarget, Buffer.from('outside'));
          const link = nodePath.join(rootDir, 'escape-link');
          await fsPromises.symlink(escapeTarget, link);

          // Act
          const result = await fs.read(link);

          // Assert
          expect(result).toEqual(new Uint8Array(Buffer.from('outside')));
          await cleanup();
        });
      });
    });

    describe('Given a lexically out-of-root absolute path (no symlink involved)', () => {
      describe('When reading it', () => {
        it('Then throws PERMISSION_DENIED (the lexical gate still exists)', async () => {
          // Arrange — proves the containment gate itself survives the move
          // to a lexical-only check: an absolute path outside every root is
          // still refused, with no I/O reaching the sibling directory.
          const { fs, siblingDir, cleanup } = await makeFs();
          const outsideFile = nodePath.join(siblingDir, 'plain.txt');
          await fsPromises.writeFile(outsideFile, Buffer.from('sibling'));

          // Act
          let caught: unknown;
          try {
            await fs.read(outsideFile);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given a literal absolute path whose text begins with a `..` segment that resolves back inside root', () => {
      describe('When reading it', () => {
        it('Then it is allowed — the raw `..` still routes through resolve() before the containment check', async () => {
          // Arrange — toAbsolute returns an already-absolute path verbatim
          // (no join/normalisation applied), so a literal leading `/..`
          // survives into resolveRead's candidate with its `..` starting at
          // index 1 of the raw string. The prefilter must still take the
          // resolve() branch here so the escaping-looking literal collapses
          // back to a legitimate in-root path before the prefix check runs
          // — an off-by-one on the prefilter's start-index check would
          // instead compare the UNRESOLVED literal against the root prefix
          // and wrongly refuse a read that resolves inside root.
          const { fs, rootDir, cleanup } = await makeFs();
          const target = nodePath.join(rootDir, 'existing.txt');
          await fsPromises.writeFile(target, Buffer.from('inside'));
          // Insert the `..` immediately AFTER the path's own root so the
          // literal stays collapsible on both platforms: `/../var/…` on
          // POSIX, `C:\..\Users\…` on Windows. Prefixing the whole absolute
          // path with `/..` instead would produce `/..C:\Users\…` on
          // Windows — a single nonsense segment that resolve() cannot
          // collapse back inside the root.
          // Concatenated, never `join`ed — `join` normalises the `..` away at
          // construction time, which is exactly the collapsing the adapter is
          // supposed to be doing.
          const { root } = nodePath.parse(rootDir);
          const belowRoot = rootDir.slice(root.length);
          const sep = nodePath.sep;
          const literalDotDotPrefix = `${root}..${sep}${belowRoot}${sep}existing.txt`;

          // Act
          const result = await fs.read(literalDotDotPrefix);

          // Assert
          expect(result).toEqual(new Uint8Array(Buffer.from('inside')));
          await cleanup();
        });
      });
    });

    describe('Given pre-existing symlink at target leaf', () => {
      describe('When write', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const escapeTarget = nodePath.join(siblingDir, 'victim.txt');
          await fsPromises.writeFile(escapeTarget, Buffer.from('before'));
          const link = nodePath.join(rootDir, 'evil-link');
          await fsPromises.symlink(escapeTarget, link);

          // Act
          let caught: unknown;
          try {
            await fs.write(link, new Uint8Array([9, 9, 9]));
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given in-root directory symlink pointing outside root', () => {
      describe('When lstat of child path', () => {
        it('Then it follows the directory symlink (lstat containment is lexical, git parity)', async () => {
          // Arrange — plant a directory symlink inside root that resolves outside root.
          // The link's OWN path is lexically inside root; lstat no longer realpaths
          // any parent for containment, so the escaping directory is followed.
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'outside-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          await fsPromises.writeFile(nodePath.join(siblingDir, 'child.txt'), Buffer.from([1]));

          // Act
          const stat = await fs.lstat(nodePath.join('outside-dir', 'child.txt'));

          // Assert
          expect(stat.isFile).toBe(true);
          expect(stat.isSymbolicLink).toBe(false);
          await cleanup();
        });
      });
    });

    describe('Given a directory symlink in root pointing outside root', () => {
      describe('When readdir is called through it', () => {
        it('Then it follows the directory symlink (read-side containment is lexical, git parity)', async () => {
          // Arrange — the link's OWN path is lexically inside root; only its
          // target escapes. readdir shares read-mode containment with
          // `read`/`stat`/`lstat`, so the escape is admitted (matches git's
          // own behaviour).
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-readdir-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          await fsPromises.writeFile(nodePath.join(siblingDir, 'child.txt'), Buffer.from([1]));

          // Act
          const entries = await fs.readdir(dirLink);

          // Assert
          expect(entries.map((entry) => entry.name)).toContain('child.txt');
          await cleanup();
        });
      });
    });

    describe('Given a lexically out-of-root absolute path targeted by readdir (no symlink involved)', () => {
      describe('When readdir is called on it', () => {
        it('Then throws PERMISSION_DENIED (the lexical gate still exists)', async () => {
          // Arrange — the gate proof sibling to the symlink-follows case
          // above: an absolute path outside every root is still refused,
          // with no I/O reaching the sibling directory.
          const { fs, siblingDir, cleanup } = await makeFs();

          // Act
          let caught: unknown;
          try {
            await fs.readdir(siblingDir);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given relative path', () => {
      describe('When reading', () => {
        it('Then resolves against rootDir (not CWD)', async () => {
          // Arrange
          const { fs, rootDir, cleanup } = await makeFs();
          const content = new Uint8Array([5, 6, 7]);
          await fsPromises.writeFile(nodePath.join(rootDir, 'relative.bin'), content);

          // Act
          const result = await fs.read('relative.bin');

          // Assert
          expect(result).toEqual(content);
          await cleanup();
        });
      });
    });

    describe('Given file with ns-precision stat', () => {
      describe('When stat', () => {
        it('Then ctimeNs and mtimeNs are populated', async () => {
          // Arrange
          const { fs, rootDir, cleanup } = await makeFs();
          const path = nodePath.join(rootDir, 'ns.bin');
          await fsPromises.writeFile(path, Buffer.from([1]));

          // Act
          const stat = await fs.stat(path);

          // Assert — bigint option is required to populate ns fields; without it both would be undefined.
          expect(typeof stat.ctimeNs).toBe('bigint');
          expect(typeof stat.mtimeNs).toBe('bigint');
          expect((stat.ctimeNs as bigint) > 0n).toBe(true);
          expect((stat.mtimeNs as bigint) > 0n).toBe(true);
          await cleanup();
        });
      });
    });

    describe('Given file with ns-precision lstat', () => {
      describe('When lstat', () => {
        it('Then ctimeNs and mtimeNs are populated', async () => {
          // Arrange — lstat also passes { bigint: true }; kills ObjectLiteral/BooleanLiteral mutants on lstat's option.
          const { fs, rootDir, cleanup } = await makeFs();
          const path = nodePath.join(rootDir, 'ns-lstat.bin');
          await fsPromises.writeFile(path, Buffer.from([1]));

          // Act
          const stat = await fs.lstat(path);

          // Assert
          expect(typeof stat.ctimeNs).toBe('bigint');
          expect(typeof stat.mtimeNs).toBe('bigint');
          expect((stat.ctimeNs as bigint) > 0n).toBe(true);
          expect((stat.mtimeNs as bigint) > 0n).toBe(true);
          await cleanup();
        });
      });
    });

    describe('Given deeply nested path', () => {
      describe('When mkdir', () => {
        it('Then creates every intermediate directory (recursive:true)', async () => {
          // Arrange — without { recursive: true } the nested mkdir would fail with ENOENT on the first missing parent.
          const { fs, rootDir, cleanup } = await makeFs();
          const deep = nodePath.join(rootDir, 'a', 'b', 'c', 'd');

          // Act
          await fs.mkdir(deep);

          // Assert
          const stat = await fsPromises.stat(deep);
          expect(stat.isDirectory()).toBe(true);
          await cleanup();
        });
      });
    });

    describe('Given in-root symlink leaf whose target exists in root', () => {
      describe('When read', () => {
        it('Then follows the symlink (read mode must not reject symlink leaves)', async () => {
          // Arrange — distinguishes read mode from creation mode; in creation the leaf symlink is
          // rejected for security, but read mode must transparently follow it.
          const { fs, rootDir, cleanup } = await makeFs();
          const target = nodePath.join(rootDir, 'target.txt');
          const link = nodePath.join(rootDir, 'follow-link.txt');
          await fsPromises.writeFile(target, Buffer.from([7, 8, 9]));
          await fsPromises.symlink(target, link);

          // Act
          const result = await fs.read(link);

          // Assert
          expect(result).toEqual(new Uint8Array([7, 8, 9]));
          await cleanup();
        });
      });
    });

    describe('Given broken in-root symlink', () => {
      describe('When read', () => {
        it('Then throws FILE_NOT_FOUND (not PERMISSION_DENIED)', async () => {
          // Arrange — a broken symlink: read must surface the missing target as FILE_NOT_FOUND,
          // whereas creation-mode resolution would have flagged the leaf symlink as PERMISSION_DENIED.
          const { fs, rootDir, cleanup } = await makeFs();
          const broken = nodePath.join(rootDir, 'broken-read.txt');
          await fsPromises.symlink(nodePath.join(rootDir, 'missing-target'), broken);

          // Act
          let caught: unknown;
          try {
            await fs.read(broken);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
          await cleanup();
        });
      });
    });

    describe('Given exactly rootDir path', () => {
      describe('When exists', () => {
        it('Then returns true (rootDir===resolved equality branch)', async () => {
          // Arrange — proves the `resolved !== rootDir` short-circuit in exists() is live:
          // without it the equality case would fall through to !startsWith(rootDir + sep) and throw.
          const { fs, rootDir, cleanup } = await makeFs();

          // Act
          const result = await fs.exists(rootDir);

          // Assert
          expect(result).toBe(true);
          await cleanup();
        });
      });
      describe('When stat', () => {
        it('Then returns directory stat (resolveRead rootDir===candidate branch)', async () => {
          // Arrange — exercises the `normalized === root.normalized` equality
          // arm inside `resolveRead`'s containment check (kills
          // ConditionalExpression → true on the `===` clause).
          const { fs, rootDir, cleanup } = await makeFs();

          // Act
          const stat = await fs.stat(rootDir);

          // Assert
          expect(stat.isDirectory).toBe(true);
          await cleanup();
        });
      });
    });

    describe('Given rootDir path which is a symlinked directory outside its own resolved name', () => {
      describe('When exists', () => {
        it('Then realpath equality branch still accepts it', async () => {
          // Arrange — plant rootDir as /tmpA and a symlink /tmpA/loop -> /tmpA. Resolved=/tmpA/loop,
          // real=/tmpA, so the post-realpath `real !== rootDir` branch's short-circuit is exercised.
          const { fs, rootDir, cleanup } = await makeFs();
          const selfLink = nodePath.join(rootDir, 'self');
          await fsPromises.symlink(rootDir, selfLink);

          // Act — exists on the self-symlink resolves to rootDir
          const result = await fs.exists(selfLink);

          // Assert
          expect(result).toBe(true);
          await cleanup();
        });
      });
    });

    describe('Given deeply nested non-existent creation path through a symlinked directory', () => {
      describe('When write', () => {
        it('Then resolves via realpath of existing prefix (not via fallback root)', async () => {
          // Arrange — build a symlink to a real directory and write into a non-existent subfile.
          // Original realpathNearestExisting realpaths the existing prefix (resolving the symlink);
          // the MethodExpression mutant `segments.slice(0, i).join(sep) → segments` would never
          // produce a realpath-able candidate and would fall through to the root-based fallback,
          // landing the new file at `/<rootDir-link>/leaf` instead of the symlink target.
          const { fs, rootDir, cleanup } = await makeFs();
          const actualDir = nodePath.join(rootDir, 'actual');
          await fsPromises.mkdir(actualDir);
          const linkDir = nodePath.join(rootDir, 'link-to-actual');
          await fsPromises.symlink(actualDir, linkDir);
          const viaLink = nodePath.join(linkDir, 'leaf.bin');

          // Act
          await fs.write(viaLink, new Uint8Array([1, 2, 3]));

          // Assert — the file must materialize under the realpath'd target, not the symlink path.
          const realPath = nodePath.join(actualDir, 'leaf.bin');
          const stat = await fsPromises.lstat(realPath);
          expect(stat.isFile()).toBe(true);
          await cleanup();
        });
      });
    });

    describe('Given rename escape via absolute path', () => {
      describe('When rename', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          await fsPromises.writeFile(nodePath.join(rootDir, 'src.bin'), Buffer.from([1]));

          // Act
          let caught: unknown;
          try {
            await fs.rename(
              nodePath.join(rootDir, 'src.bin'),
              nodePath.join(siblingDir, 'dst.bin'),
            );
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given chmod through a symlinked leading directory that resolves outside root', () => {
      describe('When chmod', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange — the leading directory is a symlink whose OWN path is
          // lexically inside root, but whose target is not; the write guard
          // refuses before ever reaching the leaf.
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const leaf = nodePath.join(dirLink, 'child.txt');

          // Act
          let caught: unknown;
          try {
            await fs.chmod(leaf, 0o600);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given chmod on a symlink leaf whose parent is contained', () => {
      describe('When chmod', () => {
        it('Then throws PERMISSION_DENIED (no portable no-follow chmod, so the leaf is refused explicitly)', async () => {
          // Arrange — the parent directory (rootDir itself) is fully
          // contained; only the leaf is a symlink. chmod cannot use
          // O_NOFOLLOW (no such syscall variant exists portably), so it must
          // refuse this leaf via an explicit lstat rather than silently
          // re-moding whatever the link points at.
          const { fs, rootDir, cleanup } = await makeFs();
          const target = nodePath.join(rootDir, 'chmod-target.txt');
          const link = nodePath.join(rootDir, 'chmod-link');
          await fsPromises.writeFile(target, Buffer.from([1]));
          await fsPromises.symlink(target, link);

          // Act
          let caught: unknown;
          try {
            await fs.chmod(link, 0o600);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given rename src through a symlinked leading directory that resolves outside root', () => {
      describe('When rename', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-src-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const src = nodePath.join(dirLink, 'child.txt');
          const dst = nodePath.join(rootDir, 'dst.txt');

          // Act
          let caught: unknown;
          try {
            await fs.rename(src, dst);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given rename dst through a symlinked leading directory that resolves outside root', () => {
      describe('When rename', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange — rename makes two independent resolveWrite calls (src,
          // dst); this pins the dst arm's own containment guard, mirroring
          // the src-arm test above rather than relying on it.
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const src = nodePath.join(rootDir, 'src.txt');
          await fsPromises.writeFile(src, Buffer.from([1]));
          const dirLink = nodePath.join(rootDir, 'escape-dst-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const dst = nodePath.join(dirLink, 'child.txt');

          // Act
          let caught: unknown;
          try {
            await fs.rename(src, dst);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given rm through a symlinked leading directory that resolves outside root', () => {
      describe('When rm', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-rm-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const leaf = nodePath.join(dirLink, 'ghost.txt');

          // Act
          let caught: unknown;
          try {
            await fs.rm(leaf);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given a directory cached as a parent, removed by rm and re-created as a symlink leaving the root', () => {
      describe('When writing beneath the re-created path', () => {
        it('Then throws PERMISSION_DENIED and nothing lands outside the root', async () => {
          // Arrange — the first write caches `swapped-dir` as a parent; removing
          // its only child leaves that entry in place, as a leaf removal should.
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dir = nodePath.join(rootDir, 'swapped-dir');
          await fs.write(nodePath.join(dir, 'seed.txt'), new Uint8Array([1]));
          await fs.rm(nodePath.join(dir, 'seed.txt'));
          await fs.rm(dir);
          await fsPromises.symlink(siblingDir, dir);

          // Act
          let caught: unknown;
          try {
            await fs.write(nodePath.join(dir, 'escaped.txt'), new Uint8Array([2]));
          } catch (err) {
            caught = err;
          }

          // Assert
          const landedOutside = await fsPromises
            .access(nodePath.join(siblingDir, 'escaped.txt'))
            .then(() => true)
            .catch(() => false);
          await cleanup();
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          expect(landedOutside).toBe(false);
        });
      });
    });

    describe('Given fs.rm throws a non-errno error', () => {
      describe('When rm', () => {
        it('Then rethrows the original error untouched', async () => {
          // Arrange — the EISDIR-fallback catch in `rm` re-implements
          // `runFs`'s own errno-vs-non-errno split for its OWN try/catch
          // (it cannot delegate the initial call to `runFs`, since it
          // needs the raw error to detect `ERR_FS_EISDIR`), so it needs
          // its own proof of the non-errno passthrough branch.
          const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-'));
          const rootDir = await fsPromises.realpath(tempRoot);
          const original = new TypeError('boom');
          const fsOps: FsOperations = {
            ...fsPromises,
            rm: (async () => {
              throw original;
            }) as FsOperations['rm'],
          };
          const fs = new NodeFileSystem(rootDir, { fsOps });

          // Act
          let caught: unknown;
          try {
            await fs.rm(nodePath.join(rootDir, 'whatever.txt'));
          } catch (err) {
            caught = err;
          } finally {
            await fsPromises.rm(rootDir, { recursive: true, force: true });
          }

          // Assert
          expect(caught).toBe(original);
        });
      });
    });

    describe('Given fs.rm throws ERR_FS_EISDIR for a non-empty directory', () => {
      describe('When rm', () => {
        it('Then rmdir refuses with DIRECTORY_NOT_EMPTY rather than recursing', async () => {
          // Arrange
          const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-'));
          const rootDir = await fsPromises.realpath(tempRoot);
          const dir = nodePath.join(rootDir, 'busy');
          await fsPromises.mkdir(dir);
          await fsPromises.writeFile(nodePath.join(dir, 'inside.txt'), 'x');
          const fs = new NodeFileSystem(rootDir);

          // Act
          let caught: unknown;
          try {
            await fs.rm(dir);
          } catch (err) {
            caught = err;
          } finally {
            await fsPromises.rm(rootDir, { recursive: true, force: true });
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('DIRECTORY_NOT_EMPTY');
        });
      });
    });

    describe('Given rmRecursive through a symlinked leading directory that resolves outside root', () => {
      describe('When rmRecursive', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-rmrec-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const leaf = nodePath.join(dirLink, 'ghost-tree');

          // Act
          let caught: unknown;
          try {
            await fs.rmRecursive(leaf);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given a NodeFileSystem constructed with an explicit removeTreeConcurrency', () => {
      describe('When rmRecursive removes more sibling files than that bound', () => {
        it('Then concurrent removals peak at exactly the bound', async () => {
          // Arrange — a fully synthetic fsOps: `lstat`/`readdir` respond
          // deterministically (no real disk I/O, so no OS-scheduling
          // jitter) and `rm` is instrumented to count in-flight calls. A
          // bound of 3, distinct from the historical default of 8, so a
          // "still uses the default" regression fails loudly.
          const concurrency = 3;
          const width = concurrency + 4;
          const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-'));
          const rootDir = await fsPromises.realpath(tempRoot);
          const { fsOps, getMaxInFlight } = fakeRemoveTreeFsOps(rootDir, width);
          const fs = new NodeFileSystem(rootDir, { fsOps, removeTreeConcurrency: concurrency });

          // Act
          try {
            await fs.rmRecursive(rootDir);

            // Assert
            expect(getMaxInFlight()).toBe(concurrency);
          } finally {
            await fsPromises.rm(rootDir, { recursive: true, force: true });
          }
        });
      });
    });

    describe('Given a NodeFileSystem constructed without removeTreeConcurrency', () => {
      describe('When rmRecursive removes more sibling files than the historical default', () => {
        it('Then concurrent removals peak at exactly 8, the default preserved for existing callers', async () => {
          // Arrange — same synthetic fsOps, default constructor arity, so a
          // regression that stops threading the constructor default (8)
          // through to `mapConcurrent` fails loudly.
          const width = 12;
          const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-'));
          const rootDir = await fsPromises.realpath(tempRoot);
          const { fsOps, getMaxInFlight } = fakeRemoveTreeFsOps(rootDir, width);
          const fs = new NodeFileSystem(rootDir, { fsOps });

          // Act
          try {
            await fs.rmRecursive(rootDir);

            // Assert
            expect(getMaxInFlight()).toBe(8);
          } finally {
            await fsPromises.rm(rootDir, { recursive: true, force: true });
          }
        });
      });
    });

    describe('Given openWithNoFollow(write) through a symlinked leading directory that resolves outside root', () => {
      describe('When openWithNoFollow', () => {
        it('Then throws PERMISSION_DENIED', async () => {
          // Arrange
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-open-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const leaf = nodePath.join(dirLink, 'ghost.bin');

          // Act
          let caught: unknown;
          try {
            await fs.openWithNoFollow(leaf, 'write');
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          await cleanup();
        });
      });
    });

    describe('Given openWithNoFollow(read) through a symlinked leading directory that resolves outside root', () => {
      describe('When openWithNoFollow', () => {
        it('Then it follows the directory symlink and opens the target (read-mode containment is lexical, like read/lstat/readdir)', async () => {
          // Arrange — the link's OWN path is lexically inside root; only its
          // target escapes. openWithNoFollow(read) must route through
          // resolveRead (lexical, syscall-free), not resolveWrite's
          // realpath-based escape check the write-mode test above proves —
          // otherwise a legitimate read through a symlinked leading
          // directory would be wrongly refused.
          const { fs, rootDir, siblingDir, cleanup } = await makeFs();
          const dirLink = nodePath.join(rootDir, 'escape-open-read-dir');
          await fsPromises.symlink(siblingDir, dirLink);
          const target = nodePath.join(siblingDir, 'child.bin');
          await fsPromises.writeFile(target, Buffer.from([7, 8, 9]));

          // Act
          const handle = await fs.openWithNoFollow(nodePath.join(dirLink, 'child.bin'), 'read');
          const buffer = new Uint8Array(3);
          let bytes = 0;
          try {
            bytes = await handle.read(buffer, 0, 3);
          } finally {
            await handle.close();
          }

          // Assert
          expect(bytes).toBe(3);
          expect(buffer).toEqual(new Uint8Array([7, 8, 9]));
          await cleanup();
        });
      });
    });

    // POSIX-only real-fs tests (chmod mode bits, real symlinks, locked
    // directories, open(dir)) live in `test/integration/posix-only/`:
    // they assert POSIX-specific OS semantics (mode bits, ELOOP/EISDIR
    // errnos, dev-mode-gated fs.symlink) that don't apply on Windows.
    // The adapter's response to those errnos is verified cross-platform
    // via DI in `node-file-system-injected.test.ts`.

    describe('Given an opened FileHandle', () => {
      describe('When read is called without position', () => {
        it('Then position defaults to null and reads from the current cursor', async () => {
          // Arrange — exercises the `position ?? null` default branch (no contract test omits position).
          const { fs, rootDir, cleanup } = await makeFs();
          const path = nodePath.join(rootDir, 'cursor.bin');
          await fsPromises.writeFile(path, Buffer.from([1, 2, 3, 4]));
          const handle = await fs.openWithNoFollow(path, 'read');

          // Act
          const buffer = new Uint8Array(4);
          let bytes = 0;
          try {
            bytes = await handle.read(buffer, 0, 4);
          } finally {
            await handle.close();
          }

          // Assert — first read at undefined position uses the file cursor (start = offset 0).
          expect(bytes).toBe(4);
          expect(buffer).toEqual(new Uint8Array([1, 2, 3, 4]));
          await cleanup();
        });
      });
    });

    // chmod 0o000 lockdown + open(dir)-EISDIR tests live in
    // `test/integration/posix-only/node-fs-locked-directory.test.ts`.

    describe('Given a node file system', () => {
      describe('When atomicRename is invoked', () => {
        it('Then the destination holds the source bytes and the source is gone', async () => {
          // Arrange
          const { fs, rootDir, cleanup } = await makeFs();
          const src = nodePath.join(rootDir, 'atomic-src.bin');
          const dst = nodePath.join(rootDir, 'atomic-dst.bin');
          const data = Buffer.from([7, 8, 9]);
          await fsPromises.writeFile(src, data);

          // Act
          await fs.atomicRename(src, dst);

          // Assert
          expect(await fsPromises.readFile(dst)).toEqual(data);
          await expect(fsPromises.access(src)).rejects.toThrow();
          await cleanup();
        });
      });
    });
  });

  describe('internal helpers', () => {
    const makeErrnoError = (code: string | undefined): NodeJS.ErrnoException => {
      const err = new Error(code ?? 'no code') as NodeJS.ErrnoException;
      if (code !== undefined) err.code = code;
      return err;
    };

    describe('toAbsolute', () => {
      describe('Given relative path', () => {
        describe('When resolving', () => {
          it('Then joins with rootDir', () => {
            // Arrange & Act
            const result = toAbsolute('relative.txt', '/root');

            // Assert
            expect(result).toBe(nodePath.join('/root', 'relative.txt'));
          });
        });
      });

      describe('Given absolute path', () => {
        describe('When resolving', () => {
          it('Then returns path unchanged', () => {
            // Arrange & Act
            const result = toAbsolute('/already/absolute.txt', '/root');

            // Assert
            expect(result).toBe('/already/absolute.txt');
          });
        });
      });
    });

    describe('mapConcurrent', () => {
      describe('Given an empty input', () => {
        describe('When mapped', () => {
          it('Then fn is never called', async () => {
            // Arrange
            const fn = vi.fn(async () => undefined);

            await mapConcurrent([], 8, fn);

            // Assert
            expect(fn).not.toHaveBeenCalled();
          });
        });
      });

      describe('Given N items with limit P', () => {
        describe('When mapped', () => {
          it('Then no more than P calls are in flight at any time', async () => {
            // Arrange — hold each fn call until released. Track max
            // concurrent in-flight.
            const items = Array.from({ length: 12 }, (_, i) => i);
            const releases: Array<() => void> = [];
            let inFlight = 0;
            let maxInFlight = 0;
            const fn = vi.fn(async () => {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await new Promise<void>((resolve) => releases.push(resolve));
              inFlight -= 1;
            });

            // Act
            const run = mapConcurrent(items, 4, fn);
            // Release in order; the bounded-concurrency cap means only 4
            // calls are blocked at any time.
            await new Promise((r) => setTimeout(r, 0));
            while (releases.length > 0) {
              const release = releases.shift();
              release?.();
              await new Promise((r) => setTimeout(r, 0));
            }
            await run;

            // Assert
            expect(fn).toHaveBeenCalledTimes(12);
            expect(maxInFlight).toBe(4);
          });
        });
      });

      describe('Given a sparse array (with an undefined slot)', () => {
        describe('When mapped', () => {
          it('Then the worker skips the slot and exits early', async () => {
            // Arrange — `noUncheckedIndexedAccess` types `items[i]` as
            // `T | undefined`, so the worker guards with `if (item ===
            // undefined) return`. Sparse arrays are the only legal way to
            // hit that branch with a typed input.
            const items: ReadonlyArray<number | undefined> = [0, undefined, 2];
            const fn = vi.fn(async () => undefined);

            // Act — limit=1 so a single worker walks the array in order.
            await mapConcurrent(items, 1, fn);

            // Assert — worker hit the undefined slot at index 1 and
            // returned without processing item index 2.
            expect(fn).toHaveBeenCalledTimes(1);
            expect(fn).toHaveBeenCalledWith(0);
          });
        });
      });

      describe('Given a worker that throws', () => {
        describe('When mapped', () => {
          it('Then the rejection propagates AND in-flight items still complete', async () => {
            // Arrange — limit 2, four items. Worker A handles 0 then 2 (throws);
            // worker B handles 1 then 3. Promise.all rejects after worker A
            // throws but worker B's in-flight `fn(3)` resolves first, so we
            // observe all 4 calls.
            const fn = vi.fn(async (item: number) => {
              if (item === 2) throw new Error('boom');
            });

            // Act
            let caught: unknown;
            try {
              await mapConcurrent([0, 1, 2, 3], 2, fn);
            } catch (err) {
              caught = err;
            }

            // Assert
            expect(caught).toBeInstanceOf(Error);
            expect((caught as Error).message).toBe('boom');
            expect(fn).toHaveBeenCalledTimes(4);
          });
        });
      });
    });

    describe('isErrnoException', () => {
      describe('Given a generic Error without code', () => {
        describe('When checking', () => {
          it('Then returns false', () => {
            // Arrange & Act
            const result = isErrnoException(new Error('plain'));

            // Assert
            expect(result).toBe(false);
          });
        });
      });

      describe('Given an errno-like error', () => {
        describe('When checking', () => {
          it('Then returns true', () => {
            // Arrange & Act
            const result = isErrnoException(makeErrnoError('ENOENT'));

            // Assert
            expect(result).toBe(true);
          });
        });
      });

      describe('Given a non-Error value', () => {
        describe('When checking', () => {
          it('Then returns false', () => {
            // Arrange & Act
            const result = isErrnoException('not an error');

            // Assert
            expect(result).toBe(false);
          });
        });
      });
    });

    describe('mapErrno', () => {
      describe('Given an errno code on the underlying error', () => {
        describe('When mapping', () => {
          it.each([
            {
              code: 'ENOENT',
              path: '/missing',
              expectedCode: 'FILE_NOT_FOUND',
              label: 'ENOENT returns FILE_NOT_FOUND',
            },
            {
              code: 'EEXIST',
              path: '/existing',
              expectedCode: 'FILE_EXISTS',
              label: 'EEXIST returns FILE_EXISTS',
            },
            {
              code: 'ENOTDIR',
              path: '/not-dir',
              expectedCode: 'NOT_A_DIRECTORY',
              label: 'ENOTDIR returns NOT_A_DIRECTORY',
            },
            {
              code: 'EACCES',
              path: '/locked',
              expectedCode: 'PERMISSION_DENIED',
              label: 'EACCES returns PERMISSION_DENIED',
            },
            {
              code: 'EPERM',
              path: '/locked',
              expectedCode: 'PERMISSION_DENIED',
              label: 'EPERM returns PERMISSION_DENIED',
            },
            {
              code: 'ELOOP',
              path: '/looping',
              expectedCode: 'PERMISSION_DENIED',
              label: 'ELOOP returns PERMISSION_DENIED (symlink-refusal contract)',
            },
            {
              code: 'EISDIR',
              path: '/some-dir',
              expectedCode: 'PERMISSION_DENIED',
              extra: (data: TsgitError['data']) => {
                if (data.code === 'PERMISSION_DENIED') expect(data.path).toBe('/some-dir');
              },
              label: 'EISDIR returns PERMISSION_DENIED (open-directory refusal, cross-platform)',
            },
            {
              code: 'ENAMETOOLONG',
              path: '/repo/.git/refs/heads/overlong',
              expectedCode: 'PATH_TOO_LONG',
              extra: (data: TsgitError['data']) => {
                if (data.code === 'PATH_TOO_LONG')
                  expect(data.path).toBe('/repo/.git/refs/heads/overlong');
              },
              label: 'ENAMETOOLONG returns PATH_TOO_LONG carrying the path',
            },
            {
              code: 'EOTHER',
              path: '/weird',
              expectedCode: 'UNSUPPORTED_OPERATION',
              extra: (data: TsgitError['data']) => {
                if (data.code === 'UNSUPPORTED_OPERATION') {
                  expect(data.operation).toBe('filesystem');
                  expect(data.reason).toBe('EOTHER');
                }
              },
              label:
                'an unknown errno code returns UNSUPPORTED_OPERATION with operation="filesystem" and the code as reason',
            },
            {
              code: undefined,
              path: '/weird',
              expectedCode: 'UNSUPPORTED_OPERATION',
              extra: (data: TsgitError['data']) => {
                if (data.code === 'UNSUPPORTED_OPERATION') {
                  expect(data.operation).toBe('filesystem');
                  expect(data.reason).toBe('UNKNOWN');
                }
              },
              label: 'an undefined code: operation="filesystem" and reason falls back to "UNKNOWN"',
            },
            {
              code: 'ENOTEMPTY',
              path: '/non-empty-dir',
              expectedCode: 'DIRECTORY_NOT_EMPTY',
              extra: (data: TsgitError['data']) => {
                if (data.code === 'DIRECTORY_NOT_EMPTY') expect(data.path).toBe('/non-empty-dir');
              },
              label:
                'ENOTEMPTY returns DIRECTORY_NOT_EMPTY (non-empty rmdir is distinct from a wrong-shape path)',
            },
          ])('Then $label', ({ code, path, expectedCode, extra }) => {
            // Arrange
            const err = makeErrnoError(code);

            // Act
            const result = mapErrno(err, path);

            // Assert
            expect(result.data.code).toBe(expectedCode);
            extra?.(result.data);
          });
        });
      });
    });

    describe('nonBlockFlag', () => {
      describe('Given a `constants` object with O_NONBLOCK set', () => {
        describe('When computing the flag', () => {
          it('Then it returns O_NONBLOCK unchanged', () => {
            // Arrange & Act
            const result = nonBlockFlag({ O_NONBLOCK: 2048 });

            // Assert
            expect(result).toBe(2048);
          });
        });
      });

      describe('Given a `constants` object with no O_NONBLOCK (Windows)', () => {
        describe('When computing the flag', () => {
          it('Then it falls back to 0', () => {
            // Arrange & Act
            const result = nonBlockFlag({});

            // Assert
            expect(result).toBe(0);
          });
        });
      });
    });

    describe('isCreationLeafSymlink', () => {
      describe('Given ok=true with isSymlink=false', () => {
        describe('When interpreting', () => {
          it('Then reports no symlink leaf', () => {
            // Arrange + Act
            const result = isCreationLeafSymlink({ ok: true, isSymlink: false }, '/x');

            // Assert
            expect(result).toBe(false);
          });
        });
      });

      describe('Given ok=true with isSymlink=true', () => {
        describe('When interpreting', () => {
          it('Then reports a symlink leaf', () => {
            // Arrange + Act
            const result = isCreationLeafSymlink({ ok: true, isSymlink: true }, '/symlinked-leaf');

            // Assert
            expect(result).toBe(true);
          });
        });
      });

      describe('Given ok=false with ENOENT error', () => {
        describe('When interpreting', () => {
          it('Then reports no symlink leaf (leaf absent is expected)', () => {
            // Arrange + Act
            const result = isCreationLeafSymlink(
              { ok: false, err: makeErrnoError('ENOENT') },
              '/to-create',
            );

            // Assert
            expect(result).toBe(false);
          });
        });
      });

      describe('Given ok=false with EACCES (non-ENOENT errno)', () => {
        describe('When interpreting', () => {
          it('Then throws PERMISSION_DENIED (NOT silently swallowed)', () => {
            // Arrange
            let caught: unknown;
            try {
              isCreationLeafSymlink({ ok: false, err: makeErrnoError('EACCES') }, '/guarded');
            } catch (err) {
              caught = err;
            }
            // Assert
            expect(caught).toBeInstanceOf(TsgitError);
            expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
          });
        });
      });

      describe('Given ok=false with non-errno throwable', () => {
        describe('When interpreting', () => {
          it('Then re-bubbles the original error', () => {
            // Arrange
            const original = new RangeError('weird');
            let caught: unknown;
            try {
              isCreationLeafSymlink({ ok: false, err: original }, '/weird');
            } catch (err) {
              caught = err;
            }
            // Assert
            expect(caught).toBe(original);
          });
        });
      });
    });

    describe('runFs', () => {
      describe('Given op throwing an errno exception', () => {
        describe('When running', () => {
          it('Then throws mapped TsgitError', async () => {
            // Arrange
            let caught: unknown;
            try {
              await runFs(async () => {
                throw makeErrnoError('ENOENT');
              }, '/missing.txt');
            } catch (err) {
              caught = err;
            }

            // Assert
            expect(caught).toBeInstanceOf(TsgitError);
            expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
          });
        });
      });

      describe('Given op throwing a non-errno error', () => {
        describe('When running', () => {
          it('Then rethrows the original error untouched', async () => {
            // Arrange
            const original = new TypeError('not an errno');

            // Act
            let caught: unknown;
            try {
              await runFs(async () => {
                throw original;
              }, '/x');
            } catch (err) {
              caught = err;
            }

            // Assert
            expect(caught).toBe(original);
          });
        });
      });

      describe('Given successful op', () => {
        describe('When running', () => {
          it('Then returns the op result', async () => {
            // Arrange & Act
            const result = await runFs(async () => 42, '/ok');

            // Assert
            expect(result).toBe(42);
          });
        });
      });
    });

    describe('realpathNearestExisting', () => {
      describe('Given path with a non-existent leaf', () => {
        describe('When resolving', () => {
          it('Then returns canonical prefix + tail', async () => {
            // Arrange — create a real directory, append a non-existent file
            const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-rne-'));
            const real = await fsPromises.realpath(tempRoot);
            const nonExistent = nodePath.join(real, 'deep', 'missing.txt');

            // Act
            const result = await realpathNearestExisting(nonExistent);

            // Assert
            expect(result).toBe(nonExistent);

            // Cleanup
            await fsPromises.rm(tempRoot, { recursive: true, force: true });
          });
        });
      });

      describe('Given fully non-existent path', () => {
        describe('When resolving', () => {
          it('Then returns root joined with every non-existent segment (loop-exhausted branch)', async () => {
            // Arrange & Act
            const result = await realpathNearestExisting('/totally/made/up/path/doesnotexist');

            // Assert — original joins realpath('/')='/' with every segment; a mutant that returns
            // root only (ConditionalExpression → false) would drop the tail entirely.
            const root = await fsPromises.realpath('/');
            const expected = nodePath.join(root, 'totally', 'made', 'up', 'path', 'doesnotexist');
            expect(result).toBe(expected);
          });
        });
      });

      describe('Given the root path itself', () => {
        describe('When resolving', () => {
          it('Then returns the realpath of root (empty-segments branch)', async () => {
            // Arrange & Act
            const result = await realpathNearestExisting('/');

            // Assert
            const root = await fsPromises.realpath('/');
            expect(result).toBe(root);
          });
        });
      });

      describe('Given path whose existing prefix is a symlinked directory', () => {
        describe('When resolving', () => {
          it('Then prefix realpath is attached (not the original symlink path)', async () => {
            // Arrange — original code realpaths the longest existing prefix so symlinks are resolved.
            // The MethodExpression mutant `segments.slice(0, i).join(sep) → segments` builds a bogus
            // candidate string from the array and never succeeds, silently falling through to the
            // fallback which leaves the symlink component unresolved.
            const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-rne-sym-'));
            const resolvedRoot = await fsPromises.realpath(tempRoot);
            const actualDir = nodePath.join(resolvedRoot, 'actual');
            const linkDir = nodePath.join(resolvedRoot, 'link-to-actual');
            await fsPromises.mkdir(actualDir);
            await fsPromises.symlink(actualDir, linkDir);
            const nonExistentLeaf = nodePath.join(linkDir, 'missing.txt');

            // Act
            const result = await realpathNearestExisting(nonExistentLeaf);

            // Assert — prefix realpath substitutes link-to-actual → actual
            expect(result).toBe(nodePath.join(actualDir, 'missing.txt'));

            // Cleanup
            await fsPromises.rm(tempRoot, { recursive: true, force: true });
          });
        });
      });

      // The non-ENOENT-rethrow tests for realpathNearestExisting / exists /
      // assertLeafSafeToWrite live in `node-file-system-injected.test.ts`:
      // they pass a per-instance `FsOperations` fake to control
      // the realpath/lstat errno surface, which makes them cross-platform
      // (POSIX hosts produce ENOTDIR for "file used as directory"; Windows
      // produces ENOENT or EINVAL — the test is about how
      // `realpathNearestExisting` rethrows arbitrary errno-bearing
      // rejections, not about which errno).
    });

    describe('mapStat', () => {
      const makeBigIntStat = (overrides: Partial<Parameters<typeof mapStat>[0]> = {}) => ({
        ctimeMs: BigInt(1_000_000),
        mtimeMs: BigInt(2_000_000),
        dev: BigInt(1),
        ino: BigInt(2),
        mode: BigInt(0o100644),
        uid: BigInt(1000),
        gid: BigInt(1000),
        size: BigInt(42),
        ctimeNs: BigInt(1_000_000_000),
        mtimeNs: BigInt(2_000_000_000),
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        ...overrides,
      });

      describe('Given stat with ctimeNs and mtimeNs', () => {
        describe('When mapping', () => {
          it('Then result includes the ns fields', () => {
            // Arrange & Act
            const result = mapStat(makeBigIntStat());

            // Assert — key PRESENCE, not just value: a mutant collapsing the
            // conditional spread to an unconditional one would still pass a
            // toBe(...) check on the present-fields case, so `in` is what
            // actually pins the branch.
            expect('ctimeNs' in result).toBe(true);
            expect('mtimeNs' in result).toBe(true);
            expect(result.ctimeNs).toBe(BigInt(1_000_000_000));
            expect(result.mtimeNs).toBe(BigInt(2_000_000_000));
          });
        });
      });

      describe('Given stat missing ctimeNs/mtimeNs', () => {
        describe('When mapping', () => {
          it('Then result omits the ns fields', () => {
            // Arrange — build a stat-shaped object without ns fields (must omit rather than assign undefined under exactOptionalPropertyTypes)
            const base = makeBigIntStat();
            const { ctimeNs: _omitCtime, mtimeNs: _omitMtime, ...rest } = base;

            // Act
            const result = mapStat(rest);

            // Assert — key ABSENCE (`in`), not merely an undefined value: a
            // mutant that assigns `mtimeNs: undefined` unconditionally would
            // still pass a toBeUndefined() check alone.
            expect('ctimeNs' in result).toBe(false);
            expect('mtimeNs' in result).toBe(false);
            expect(result.ctimeNs).toBeUndefined();
            expect(result.mtimeNs).toBeUndefined();
            expect(result.size).toBe(42);
          });
        });
      });
    });

    // `NodeFileSystem.exists` non-ENOENT and escape-branch tests +
    // `assertLeafSafeToWrite` non-ENOENT-on-leaf-lstat tests both moved to
    // `node-file-system-injected.test.ts` where per-instance `FsOperations`
    // fakes control the errno surface — see comment above.
  });

  describe('isWindowsSymlinkRefusal', () => {
    const posix = posixPolicy;
    const windows = windowsPolicy;

    describe('Given an error and a host policy', () => {
      describe('When isWindowsSymlinkRefusal is called', () => {
        it.each([
          {
            err: new TsgitError({ code: 'PERMISSION_DENIED', path: 'p' as never }),
            policy: posix,
            expected: false,
            label:
              'a POSIX host with a PERMISSION_DENIED error returns false (never uses the discriminator)',
          },
          {
            err: new TsgitError({ code: 'PERMISSION_DENIED', path: 'p' as never }),
            policy: windows,
            expected: true,
            label: 'a Windows host with a PERMISSION_DENIED error returns true',
          },
          {
            err: new TsgitError({
              code: 'UNSUPPORTED_OPERATION',
              operation: 'filesystem',
              reason: 'EISDIR',
            }),
            policy: windows,
            expected: true,
            label: 'a Windows host with an UNSUPPORTED_OPERATION error returns true',
          },
          {
            err: new Error('raw'),
            policy: windows,
            expected: false,
            label: 'a Windows host with a non-TsgitError returns false',
          },
          {
            err: new TsgitError({ code: 'FILE_NOT_FOUND', path: 'p' as never }),
            policy: windows,
            expected: false,
            label: 'a Windows host with a TsgitError of unrelated kind returns false',
          },
        ])('Then $label', ({ err, policy, expected }) => {
          // Arrange & Act
          const result = isWindowsSymlinkRefusal(err, policy);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('pathContains', () => {
    const posix = posixPolicy;
    const windows = windowsPolicy;
    const hostPath = nodePath.resolve('/some/dir');

    describe('Given a parent and a child path', () => {
      describe('When pathContains is called', () => {
        it.each([
          {
            parent: '/tmp/foo',
            child: '/tmp/foo',
            policy: posix,
            expected: true,
            label: 'parent === child returns true',
          },
          {
            parent: '/tmp/foo',
            child: '/tmp/foo/bar/baz.bin',
            policy: posix,
            expected: true,
            label: 'a child strictly inside parent (POSIX) returns true',
          },
          {
            parent: '/tmp/foo',
            child: '/etc/passwd',
            policy: posix,
            expected: false,
            label: 'a child outside parent returns false',
          },
          {
            parent: '/tmp/foo',
            child: '/tmp/foobar',
            policy: posix,
            expected: false,
            label:
              "a prefix-only match (parent='/tmp/foo', child='/tmp/foobar') returns false (kills missing-separator mutant)",
          },
          {
            // Windows-shaped paths to match the platform separator.
            parent: 'C:\\Users\\Foo',
            child: 'c:\\users\\foo\\bar.bin',
            policy: windows,
            expected: true,
            label:
              'a Windows host with case-different prefix paths returns true (case-insensitive)',
          },
          {
            parent: 'C:\\Users\\Foo',
            child: 'c:\\users\\FOO',
            policy: windows,
            expected: true,
            label:
              'a Windows host with child equal to parent in different case returns true (identity arm)',
          },
          {
            parent: '/Users/Foo',
            child: '/users/foo/bar',
            policy: posix,
            expected: false,
            label:
              'a POSIX host with the same path in different case returns false (case-sensitive)',
          },
          {
            // Exercises the `policy = nativePolicy` default binding.
            parent: hostPath,
            child: hostPath,
            policy: undefined,
            expected: true,
            label:
              'no policy argument defaults to nativePolicy; parent === child on the host platform returns true',
          },
        ])('Then $label', ({ parent, child, policy, expected }) => {
          // Arrange & Act
          const result = pathContains(parent, child, policy);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });
});

describe('NodeFileSystem config-path capabilities', () => {
  describe('Given the homedir() method', () => {
    describe('When called', () => {
      it('Then returns the value reported by os.homedir()', async () => {
        // Arrange
        const tmp = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-fs-'));
        try {
          const fs = new NodeFileSystem(tmp, { pathPolicy: posixPolicy });

          // Act
          const result = fs.homedir();

          // Assert
          expect(result).toBe(os.homedir());
        } finally {
          await fsPromises.rm(tmp, { recursive: true, force: true });
        }
      });
    });
  });

  describe('Given the xdgConfigHome() method', () => {
    describe('When $XDG_CONFIG_HOME is read', () => {
      it.each([
        {
          envValue: '/custom/cfg',
          expected: '/custom/cfg',
          label: 'set to "/custom/cfg" returns "/custom/cfg"',
        },
        {
          envValue: undefined,
          expected: nodePath.join(os.homedir(), '.config'),
          label: 'unset returns "<homedir>/.config"',
        },
        {
          envValue: '',
          expected: nodePath.join(os.homedir(), '.config'),
          label:
            'set to the empty string falls back to "<homedir>/.config" (treats empty as unset)',
        },
      ])('Then $label', async ({ envValue, expected }) => {
        // Arrange
        const tmp = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-fs-'));
        const prior = process.env['XDG_CONFIG_HOME'];
        try {
          if (envValue === undefined) delete process.env['XDG_CONFIG_HOME'];
          else process.env['XDG_CONFIG_HOME'] = envValue;
          const fs = new NodeFileSystem(tmp, { pathPolicy: posixPolicy });

          // Act
          const result = fs.xdgConfigHome();

          // Assert
          expect(result).toBe(expected);
        } finally {
          if (prior === undefined) delete process.env['XDG_CONFIG_HOME'];
          else process.env['XDG_CONFIG_HOME'] = prior;
          await fsPromises.rm(tmp, { recursive: true, force: true });
        }
      });
    });
  });

  describe('Given the systemConfigPath() method', () => {
    describe('When process.platform and $ProgramData vary', () => {
      it.each([
        {
          platform: 'linux' as const,
          policy: posixPolicy,
          programData: undefined,
          expected: '/etc/gitconfig',
          label: 'a POSIX platform (linux/darwin) returns "/etc/gitconfig"',
        },
        {
          platform: 'win32' as const,
          policy: windowsPolicy,
          programData: 'D:\\PD',
          expected: 'D:\\PD\\Git\\config',
          label: '"win32" with $ProgramData set returns "<ProgramData>\\Git\\config"',
        },
        {
          platform: 'win32' as const,
          policy: windowsPolicy,
          programData: undefined,
          expected: 'C:\\ProgramData\\Git\\config',
          label: '"win32" with $ProgramData unset falls back to "C:\\ProgramData\\Git\\config"',
        },
      ])('Then $label', async ({ platform, policy, programData, expected }) => {
        // Arrange
        const tmp = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-fs-'));
        const priorPlatform = process.platform;
        const priorProgramData = process.env['ProgramData'];
        try {
          Object.defineProperty(process, 'platform', { value: platform, configurable: true });
          if (programData === undefined) delete process.env['ProgramData'];
          else process.env['ProgramData'] = programData;
          const fs = new NodeFileSystem(tmp, { pathPolicy: policy });

          // Act
          const result = fs.systemConfigPath();

          // Assert
          expect(result).toBe(expected);
        } finally {
          Object.defineProperty(process, 'platform', {
            value: priorPlatform,
            configurable: true,
          });
          if (priorProgramData === undefined) delete process.env['ProgramData'];
          else process.env['ProgramData'] = priorProgramData;
          await fsPromises.rm(tmp, { recursive: true, force: true });
        }
      });
    });
  });
});

describe('NodeFileSystem multi-root containment', () => {
  /** The errno of an lstat that must have failed — `'ENOENT'` proves nothing was created. */
  const lstatErrorCode = async (path: string): Promise<string | undefined> =>
    fsPromises.lstat(path).then(
      () => undefined,
      (err: NodeJS.ErrnoException) => err.code,
    );

  /**
   * Three sibling directories under one parent: two are containment roots,
   * the third is not. Every "outside" path therefore still lives under the
   * roots' common ancestor — the shape a linked worktree produces, and the
   * one a common-ancestor root would wrongly admit.
   */
  const makeMultiRootFs = async (): Promise<{
    readonly sut: NodeFileSystem;
    readonly rootA: string;
    readonly rootB: string;
    readonly outsideDir: string;
    readonly cleanup: () => Promise<void>;
  }> => {
    const tempBase = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-multi-'));
    const base = await fsPromises.realpath(tempBase);
    const rootA = nodePath.join(base, 'root-a');
    const rootB = nodePath.join(base, 'root-b');
    const outsideDir = nodePath.join(base, 'outside');
    await fsPromises.mkdir(rootA, { recursive: true });
    await fsPromises.mkdir(rootB, { recursive: true });
    await fsPromises.mkdir(outsideDir, { recursive: true });
    return {
      sut: new NodeFileSystem([rootA, rootB]),
      rootA,
      rootB,
      outsideDir,
      cleanup: () => fsPromises.rm(base, { recursive: true, force: true }),
    };
  };

  describe('Given a file under the SECOND root', () => {
    describe('When reading it', () => {
      it('Then it returns the file content', async () => {
        // Arrange
        const { sut, rootB, cleanup } = await makeMultiRootFs();
        const file = nodePath.join(rootB, 'second.txt');
        await fsPromises.writeFile(file, 'from-root-b');

        // Act
        const result = await sut.readUtf8(file);

        // Assert
        expect(result).toBe('from-root-b');
        await cleanup();
      });
    });
  });

  describe('Given a file outside every root but under their common ancestor', () => {
    describe('When reading it', () => {
      it('Then it throws PERMISSION_DENIED naming that path', async () => {
        // Arrange
        const { sut, outsideDir, cleanup } = await makeMultiRootFs();
        const file = nodePath.join(outsideDir, 'secret.txt');
        await fsPromises.writeFile(file, 'secret content');

        // Act
        let caught: unknown;
        try {
          await sut.readUtf8(file);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: file });
        await cleanup();
      });
    });
  });

  describe('Given a path outside every root but under their common ancestor', () => {
    describe('When writing to it', () => {
      it('Then it throws PERMISSION_DENIED and creates nothing', async () => {
        // Arrange
        const { sut, outsideDir, cleanup } = await makeMultiRootFs();
        const file = nodePath.join(outsideDir, 'planted.txt');

        // Act
        let caught: unknown;
        try {
          await sut.writeUtf8(file, 'owned');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: file });
        expect(await lstatErrorCode(file)).toBe('ENOENT');
        await cleanup();
      });
    });
  });

  describe('Given a symlink inside the first root targeting a file outside every root', () => {
    describe('When reading through it', () => {
      it('Then it follows the symlink (read-side containment is lexical, git parity)', async () => {
        // Arrange — the link is lexically inside root A; only its resolved
        // target escapes every root. Read-side containment no longer
        // realpaths the leaf, so the escape is admitted.
        const { sut, rootA, outsideDir, cleanup } = await makeMultiRootFs();
        const escapeTarget = nodePath.join(outsideDir, 'secret.txt');
        await fsPromises.writeFile(escapeTarget, 'secret content');
        const link = nodePath.join(rootA, 'escape-link');
        await fsPromises.symlink(escapeTarget, link);

        // Act
        const result = await sut.readUtf8(link);

        // Assert
        expect(result).toBe('secret content');
        await cleanup();
      });
    });
  });

  describe('Given a symlink inside the first root targeting a file inside the second root', () => {
    describe('When reading through it', () => {
      it('Then it returns the target content', async () => {
        // Arrange
        const { sut, rootA, rootB, cleanup } = await makeMultiRootFs();
        const target = nodePath.join(rootB, 'shared.txt');
        await fsPromises.writeFile(target, 'cross-root');
        const link = nodePath.join(rootA, 'cross-link');
        await fsPromises.symlink(target, link);

        // Act
        const result = await sut.readUtf8(link);

        // Assert
        expect(result).toBe('cross-root');
        await cleanup();
      });
    });
  });

  describe('Given a non-existent path outside every root', () => {
    describe('When probing it with exists', () => {
      it('Then it throws PERMISSION_DENIED', async () => {
        // Arrange
        const { sut, outsideDir, cleanup } = await makeMultiRootFs();
        const probe = nodePath.join(outsideDir, 'absent.txt');

        // Act
        let caught: unknown;
        try {
          await sut.exists(probe);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: probe });
        await cleanup();
      });
    });
  });

  describe('Given a non-existent path under the SECOND root', () => {
    describe('When probing it with exists', () => {
      it('Then it returns false', async () => {
        // Arrange
        const { sut, rootB, cleanup } = await makeMultiRootFs();

        // Act
        const result = await sut.exists(nodePath.join(rootB, 'absent.txt'));

        // Assert
        expect(result).toBe(false);
        await cleanup();
      });
    });
  });

  describe('Given an absolute symlink target under the SECOND root', () => {
    describe('When creating the link', () => {
      it('Then the link is created with that target', async () => {
        // Arrange
        const { sut, rootA, rootB, cleanup } = await makeMultiRootFs();
        const target = nodePath.join(rootB, 'target.txt');
        await fsPromises.writeFile(target, 'linked');
        const link = nodePath.join(rootA, 'to-root-b');

        // Act
        await sut.symlink(target, link);

        // Assert
        expect(await fsPromises.readlink(link)).toBe(target);
        await cleanup();
      });
    });
  });

  describe('Given an absolute symlink target outside every root', () => {
    describe('When creating the link', () => {
      it('Then the link is created with that target verbatim (no containment check)', async () => {
        // Arrange — git writes a symlink's target as opaque bytes, never
        // validated against the root set: the library must be able to
        // create (and later clone) a link pointing anywhere, including
        // outside every root.
        const { sut, rootA, outsideDir, cleanup } = await makeMultiRootFs();
        const target = nodePath.join(outsideDir, 'secret.txt');
        await fsPromises.writeFile(target, 'secret content');
        const link = nodePath.join(rootA, 'to-outside');

        // Act
        await sut.symlink(target, link);

        // Assert — the link exists and its target is byte-identical; the
        // target file itself is never read or touched.
        expect(await fsPromises.readlink(link)).toBe(target);
        expect(await fsPromises.readFile(target, 'utf-8')).toBe('secret content');
        await cleanup();
      });
    });
  });

  describe('Given an empty root list', () => {
    describe('When constructing the adapter', () => {
      it('Then it throws UNSUPPORTED_OPERATION rather than confining to nothing', () => {
        // Arrange
        const sut = (): NodeFileSystem => new NodeFileSystem([]);

        // Act
        let caught: unknown;
        try {
          sut();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'constructor',
          reason: 'NodeFileSystem requires at least one root',
        });
      });
    });
  });

  describe('Given a root that does not exist yet', () => {
    describe('When probing a path under it with exists', () => {
      it('Then it returns false instead of surfacing the root ENOENT', async () => {
        // Arrange — a `worktree add` target is a legitimate root the caller
        // is about to create; it must not break every call until it exists.
        const { rootA, cleanup } = await makeMultiRootFs();
        const pending = nodePath.join(nodePath.dirname(rootA), 'not-yet');
        const sut = new NodeFileSystem([rootA, pending]);

        // Act
        const result = await sut.exists(nodePath.join(pending, 'file.txt'));

        // Assert
        expect(result).toBe(false);
        await cleanup();
      });
    });
  });

  describe('Given a root created after the adapter was built', () => {
    describe('When writing a file under it', () => {
      it('Then the write succeeds', async () => {
        // Arrange
        const { rootA, cleanup } = await makeMultiRootFs();
        const pending = nodePath.join(nodePath.dirname(rootA), 'created-later');
        const sut = new NodeFileSystem([rootA, pending]);
        await sut.exists(nodePath.join(pending, 'file.txt'));
        await fsPromises.mkdir(pending, { recursive: true });

        // Act
        await sut.writeUtf8(nodePath.join(pending, 'file.txt'), 'late');

        // Assert
        expect(await fsPromises.readFile(nodePath.join(pending, 'file.txt'), 'utf-8')).toBe('late');
        await cleanup();
      });
    });
  });
});

describe('NodeFileSystem — sync fast path real-timer interleaving', () => {
  describe('Given a real timer scheduled before a 5000-lstat sweep through a policy-bearing adapter', () => {
    describe('When the sweep runs', () => {
      it('Then the timer fires before the sweep resolves (the turn budget actually yields)', async () => {
        // Arrange — real timers and a real `createSyncIoPolicy()`: a fake
        // clock/scheduler cannot prove the event loop truly got a turn.
        // Ordering, not elapsed time, is asserted (real-timer durations are
        // not reproducible across CI runners).
        const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-real-timer-'));
        const rootDir = await fsPromises.realpath(tempRoot);
        const file = nodePath.join(rootDir, 'existing.txt');
        await fsPromises.writeFile(file, 'x');
        const sut = new NodeFileSystem(rootDir, { syncIo: createSyncIoPolicy() });
        const order: Array<'timer' | 'sweep'> = [];
        const sweepCount = 5000;

        try {
          // Act
          setTimeout(() => order.push('timer'), 0);
          for (let i = 0; i < sweepCount; i += 1) {
            await sut.lstat(file);
          }
          order.push('sweep');

          // Assert
          expect(order[0]).toBe('timer');
        } finally {
          await fsPromises.rm(rootDir, { recursive: true, force: true });
        }
      });
    });
  });
});

describe('NodeFileSystem — tryReadUtf8 sync-arm ineligibility', () => {
  describe('Given a policy-bearing adapter and a file over the sync read gate', () => {
    describe('When tryReadUtf8 is called', () => {
      it('Then it falls back to the async arm and still returns the full content', async () => {
        // Arrange — a `maxSyncReadBytes` gate far below the file's size forces
        // `readRegularFileSync` to report "not eligible", which must be told
        // apart from a confirmed ENOENT absence: the async fallback still has
        // to run and return the real bytes, never `undefined`.
        const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-gate-'));
        const rootDir = await fsPromises.realpath(tempRoot);
        const file = nodePath.join(rootDir, 'oversized.txt');
        const content = 'x'.repeat(64);
        await fsPromises.writeFile(file, content);
        const syncIo: SyncIoPolicy = {
          ops: realSyncFsOps,
          budget: createTurnBudget(1),
          maxSyncReadBytes: 4,
        };
        const sut = new NodeFileSystem(rootDir, { syncIo });

        try {
          // Act
          const result = await sut.tryReadUtf8(file);

          // Assert
          expect(result).toBe(content);
        } finally {
          await fsPromises.rm(rootDir, { recursive: true, force: true });
        }
      });
    });
  });
});

describe('NodeFileSystem — read over the sync gate, real fs', () => {
  describe('Given a policy-bearing adapter and a real file over the sync read gate', () => {
    describe('When read is called', () => {
      it('Then it returns the full content via the real async-on-held-fd handoff', async () => {
        // Arrange — a real `realSyncFsOps` policy with the gate set far below the
        // file's size, so the sync probe opens the fd, sees it is over the gate,
        // and the production `readAsync` (promisified `fs.read` on that same fd)
        // must finish the read for real.
        const tempRoot = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-gate-read-'));
        const rootDir = await fsPromises.realpath(tempRoot);
        const file = nodePath.join(rootDir, 'oversized.bin');
        const content = 'y'.repeat(64);
        await fsPromises.writeFile(file, content);
        const syncIo: SyncIoPolicy = {
          ops: realSyncFsOps,
          budget: createTurnBudget(1),
          maxSyncReadBytes: 4,
        };
        const sut = new NodeFileSystem(rootDir, { syncIo });

        try {
          // Act
          const result = await sut.read(file);

          // Assert
          expect(Buffer.from(result).toString('utf8')).toBe(content);
        } finally {
          await fsPromises.rm(rootDir, { recursive: true, force: true });
        }
      });
    });
  });

  describe('Given a descriptor that is not open', () => {
    describe('When realSyncFsOps.readAsync is called on it', () => {
      it('Then the returned promise rejects with the underlying errno', async () => {
        // Arrange — a syntactically valid but never-opened descriptor number.
        const closedFd = 999_999;

        // Act
        const attempt = realSyncFsOps.readAsync(closedFd, Buffer.alloc(1), 0, 1, 0);

        // Assert
        await expect(attempt).rejects.toMatchObject({ code: 'EBADF' });
      });
    });
  });

  describe('Given an adapter rooted at the filesystem root', () => {
    describe('When it reads a file anywhere below that root', () => {
      it('Then the read is contained and succeeds', async () => {
        // Arrange
        const root = nodePath.parse(os.tmpdir()).root;
        const sut = new NodeFileSystem([root]);
        const dir = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-root-fs-'));
        const file = nodePath.join(dir, 'f');
        await fsPromises.writeFile(file, 'hello');

        // Act
        const result = await sut.readUtf8(file);

        // Assert
        expect(result).toBe('hello');
        await fsPromises.rm(dir, { recursive: true, force: true });
      });
    });
  });

  describe('Given a directory holding files and a sub-directory', () => {
    const seedDir = async (): Promise<string> => {
      const dir = await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-os-order-'));
      for (const name of ['a', 'b', 'm', 'y', 'z']) {
        await fsPromises.writeFile(nodePath.join(dir, name), name);
      }
      await fsPromises.mkdir(nodePath.join(dir, 'sub'));
      return dir;
    };

    describe('When readdirInOsOrder lists it', () => {
      it('Then it yields the entries in the order opendir yields them, typed as readdir types them', async () => {
        // Arrange
        const dir = await seedDir();
        const sut = new NodeFileSystem([dir]);
        const dirHandle = fsSync.opendirSync(dir);
        const osOrder: string[] = [];
        for (let entry = dirHandle.readSync(); entry !== null; entry = dirHandle.readSync()) {
          osOrder.push(entry.name);
        }
        dirHandle.closeSync();

        // Act
        const result = await sut.readdirInOsOrder?.(dir);

        // Assert
        expect(result?.map((entry) => entry.name)).toEqual(osOrder);
        const sorted = await sut.readdir(dir);
        expect(result).toEqual(osOrder.map((name) => sorted.find((entry) => entry.name === name)));
        await fsPromises.rm(dir, { recursive: true, force: true });
      });
    });

    describe('When readdirInOsOrder lists an absent path', () => {
      it('Then it refuses FILE_NOT_FOUND as readdir does', async () => {
        // Arrange
        const dir = await seedDir();
        const sut = new NodeFileSystem([dir]);
        let caught: unknown;

        // Act
        try {
          await sut.readdirInOsOrder?.(nodePath.join(dir, 'absent'));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
        await fsPromises.rm(dir, { recursive: true, force: true });
      });
    });

    describe('When readdirInOsOrder lists a file', () => {
      it('Then it refuses NOT_A_DIRECTORY as readdir does', async () => {
        // Arrange
        const dir = await seedDir();
        const sut = new NodeFileSystem([dir]);
        let caught: unknown;

        // Act
        try {
          await sut.readdirInOsOrder?.(nodePath.join(dir, 'a'));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
        await fsPromises.rm(dir, { recursive: true, force: true });
      });
    });

    describe('When readdirInOsOrder lists a path outside every root', () => {
      it('Then it refuses PERMISSION_DENIED as readdir does', async () => {
        // Arrange
        const dir = await seedDir();
        const sut = new NodeFileSystem([dir]);
        let caught: unknown;

        // Act
        try {
          await sut.readdirInOsOrder?.(os.tmpdir());
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
        await fsPromises.rm(dir, { recursive: true, force: true });
      });
    });
  });
});

describe('NodeFileSystem lstatReachableSync', () => {
  describe('Given a fresh adapter whose root set no async read has resolved yet', () => {
    describe('When the synchronous presence probe is asked', () => {
      it('Then it answers undefined so the caller falls back to the async probe', async () => {
        // Arrange
        const rootDir = await fsPromises.realpath(
          await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-')),
        );
        await fsPromises.writeFile(nodePath.join(rootDir, 'present'), 'x');
        const sut = new NodeFileSystem(rootDir);

        // Act
        const result = sut.lstatReachableSync?.(`${rootDir}/present`);

        // Assert
        expect(result).toBeUndefined();
        await fsPromises.rm(rootDir, { recursive: true, force: true });
      });
    });
  });
});

describe('NodeFileSystem lstatReachableSync — the sync I/O policy', () => {
  const withResolvedRoot = async (
    options: (rootDir: string) => ConstructorParameters<typeof NodeFileSystem>[1],
  ) => {
    const rootDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(nodePath.join(os.tmpdir(), 'tsgit-node-')),
    );
    await fsPromises.writeFile(nodePath.join(rootDir, 'present'), 'x');
    const sut = new NodeFileSystem(rootDir, options(rootDir));
    await sut.exists(`${rootDir}/present`);
    return { rootDir, sut };
  };

  describe('Given the threadpool opt-out (no sync policy) and a resolved root set', () => {
    describe('When the synchronous presence probe is asked about a present file', () => {
      it('Then the adapter offers no synchronous probe at all', async () => {
        // Arrange
        const { rootDir, sut } = await withResolvedRoot(() => ({}));

        // Act
        const result = sut.lstatReachableSync;

        // Assert
        expect(result).toBeUndefined();
        await fsPromises.rm(rootDir, { recursive: true, force: true });
      });
    });
  });

  describe('Given a sync policy whose turn budget is spent', () => {
    describe('When the synchronous presence probe is asked', () => {
      it('Then it answers undefined without calling lstatSync', async () => {
        // Arrange
        const ops = { ...realSyncFsOps };
        const lstatSync = vi.spyOn(ops, 'lstatSync');
        const admit = vi.fn<() => Promise<void> | undefined>(() => undefined);
        const budget = { ...createTurnBudget(1), admit };
        const { rootDir, sut } = await withResolvedRoot(() => ({
          syncIo: { ops, budget, maxSyncReadBytes: 1 },
        }));
        admit.mockReturnValue(Promise.resolve());
        lstatSync.mockClear();

        // Act
        const result = sut.lstatReachableSync?.(`${rootDir}/present`);

        // Assert
        expect(result).toBeUndefined();
        expect(lstatSync).not.toHaveBeenCalled();
        await fsPromises.rm(rootDir, { recursive: true, force: true });
      });
    });
  });

  describe('Given a sync policy whose turn budget has room', () => {
    describe('When the synchronous presence probe is asked', () => {
      it('Then it answers through the policy ops and charges the budget', async () => {
        // Arrange
        const ops = { ...realSyncFsOps };
        const lstatSync = vi.spyOn(ops, 'lstatSync');
        const charge = vi.fn();
        const FAKE_NOW = 4242;
        const budget = {
          ...createTurnBudget(1),
          admit: () => undefined,
          charge,
          now: () => FAKE_NOW,
        };
        const { rootDir, sut } = await withResolvedRoot(() => ({
          syncIo: { ops, budget, maxSyncReadBytes: 1 },
        }));
        lstatSync.mockClear();
        charge.mockClear();

        // Act
        const result = sut.lstatReachableSync?.(`${rootDir}/present`);

        // Assert
        expect(result).toBe(true);
        expect(lstatSync).toHaveBeenCalledTimes(1);
        expect(charge).toHaveBeenCalledTimes(1);
        expect(charge).toHaveBeenCalledWith(FAKE_NOW);
        await fsPromises.rm(rootDir, { recursive: true, force: true });
      });
    });
  });

  describe('Given a sync policy whose turn budget has room and a missing path', () => {
    describe('When the synchronous presence probe is asked', () => {
      it('Then it answers false from a lookup that returned undefined instead of throwing', async () => {
        // Arrange
        const ops = { ...realSyncFsOps };
        const lstatSync = vi.spyOn(ops, 'lstatSync');
        const budget = { ...createTurnBudget(1), admit: () => undefined };
        const { rootDir, sut } = await withResolvedRoot(() => ({
          syncIo: { ops, budget, maxSyncReadBytes: 1 },
        }));
        lstatSync.mockClear();

        // Act
        const result = sut.lstatReachableSync?.(`${rootDir}/missing`);

        // Assert
        expect(result).toBe(false);
        expect(lstatSync).toHaveBeenCalledTimes(1);
        expect(lstatSync.mock.calls[0]?.[1]).toEqual({ throwIfNoEntry: false });
        expect(lstatSync.mock.results[0]).toEqual({ type: 'return', value: undefined });
        await fsPromises.rm(rootDir, { recursive: true, force: true });
      });
    });
  });

  describe('Given a sync policy whose turn budget has room', () => {
    describe('When the synchronous presence probe is asked 17 times in a row', () => {
      it('Then the budget is consulted on the first and the seventeenth probe only', async () => {
        // Arrange
        const admit = vi.fn<() => Promise<void> | undefined>(() => undefined);
        const budget = { ...createTurnBudget(1), admit };
        const { rootDir, sut } = await withResolvedRoot(() => ({
          syncIo: { ops: { ...realSyncFsOps }, budget, maxSyncReadBytes: 1 },
        }));
        admit.mockClear();

        // Act
        const answers = Array.from({ length: 17 }, () =>
          sut.lstatReachableSync?.(`${rootDir}/present`),
        );

        // Assert
        expect(answers.every((answer) => answer === true)).toBe(true);
        expect(admit).toHaveBeenCalledTimes(2);
        await fsPromises.rm(rootDir, { recursive: true, force: true });
      });
    });
  });
});
