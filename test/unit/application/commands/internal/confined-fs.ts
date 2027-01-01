import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { MemoryFileSystem } from '../../../../../src/adapters/memory/memory-file-system.js';
import { realpathAllowingMissingLeaf } from '../../../../../src/application/primitives/internal/alternate-chain.js';
import { posixGitPathSyntax } from '../../../../../src/application/primitives/internal/git-path-syntax.js';
import { narrowAlternatePathProbe } from '../../../../../src/application/primitives/object-store.js';
import { permissionDenied } from '../../../../../src/domain/error.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileSystem } from '../../../../../src/ports/file-system.js';

const DISK = '/disk';
const WRITES: ReadonlySet<string> = new Set([
  'write',
  'writeUtf8',
  'writeExclusive',
  'append',
  'mkdir',
  'symlink',
  'rename',
  'renameDirectory',
  'rm',
  'rmRecursive',
]);

/** The arguments that name a place a call writes at: the text of a link is none. */
const placesOf = (method: string, args: ReadonlyArray<unknown>): ReadonlyArray<string> => {
  const named = method.startsWith('rename') ? args.slice(0, 2) : args.slice(0, 1);
  return (method === 'symlink' ? args.slice(1, 2) : named) as ReadonlyArray<string>;
};

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));

/** Where a write to `path` lands, whatever of it is still missing. */
const landing = async (fs: FileSystem, path: string): Promise<string> => {
  const real = await realpathAllowingMissingLeaf(posixGitPathSyntax, fs, path, path);
  return real ?? `${await landing(fs, parentOf(path))}${path.slice(parentOf(path).length)}`;
};

/** As the Node adapter: a write is refused wherever its links lead out of every root. */
const confinedTo = (disk: FileSystem, roots: ReadonlyArray<string>): FileSystem =>
  new Proxy(disk, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (typeof member !== 'function' || !WRITES.has(String(property))) return member;
      return async (...args: ReadonlyArray<unknown>) => {
        for (const path of placesOf(String(property), args)) {
          const place = await landing(disk, path);
          const inside = roots.some((root) => place === root || place.startsWith(`${root}/`));
          if (!inside) throw permissionDenied(path);
        }
        return member.apply(target, args);
      };
    },
  });

export interface ConfinedDisk {
  /** Reaches the whole disk, to lay a fixture out and to look at what a call left. */
  readonly open: Context;
  /** The same repository as an entry point opens it: its writes keep to its own directories. */
  readonly confined: Context;
  /** A directory of the disk beside the work tree. */
  readonly outside: (name: string) => string;
}

/** A repository on a disk wider than its work tree. */
export const confinedDisk = (): ConfinedDisk => {
  const fs = new MemoryFileSystem({ rootDir: DISK });
  const workDir = `${DISK}/work`;
  const base = createMemoryContext();
  const open: Context = {
    ...base,
    fs,
    cwd: workDir,
    layout: { ...base.layout, workDir, gitDir: `${workDir}/.git` },
  };
  const confined: Context = {
    ...open,
    fs: confinedTo(fs, [workDir]),
    worktreeFs: (roots) => confinedTo(fs, [workDir, ...[roots].flat()]),
    alternatePathProbe: () => narrowAlternatePathProbe(fs),
  };
  return { open, confined, outside: (name) => `${DISK}/${name}` };
};
