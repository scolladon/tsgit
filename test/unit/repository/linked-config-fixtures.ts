import { MemoryCompressor } from '../../../src/adapters/memory/memory-compressor.js';
import { MemoryFileSystem } from '../../../src/adapters/memory/memory-file-system.js';
import { MemoryHashService } from '../../../src/adapters/memory/memory-hash-service.js';
import { MemoryHttpTransport } from '../../../src/adapters/memory/memory-http-transport.js';
import { SHA1_CONFIG } from '../../../src/domain/objects/hash-config.js';
import type { ObjectContent } from '../../../src/domain/objects/index.js';
import { createLruCache } from '../../../src/domain/storage/lru-cache.js';
import type { RepositoryLayout } from '../../../src/ports/context.js';
import { openRepository, type Repository } from '../../../src/repository.js';

/** Every file of the user's or the system's that a write of a repository setting must not touch. */
export const OUTSIDE_FILES = {
  home: '/w/home/.gitconfig',
  xdg: '/w/home/.config/git/config',
  system: '/w/etc/gitconfig',
  other: '/w/other/config',
} as const;

export const THEIRS = '[theirs]\n\tkept = 1\n';

export interface LinkedWorld {
  readonly fs: MemoryFileSystem;
  readonly repo: Repository;
}

const WORKTREE_LAYOUT: RepositoryLayout = {
  workDir: '/w/repo',
  gitDir: '/w/admin',
  commonDir: '/w/common',
  bare: false,
  refStorage: 'files',
};

/** A bare repository in the common directory of {@link WORKTREE_LAYOUT}. */
export const BARE_LAYOUT: RepositoryLayout = {
  gitDir: '/w/common',
  bare: true,
  refStorage: 'files',
};

interface WideOptions {
  readonly home?: string;
  readonly layout?: RepositoryLayout;
}

/** A linked worktree on a file system that reaches past it, `present` holding {@link THEIRS}. */
export const openWide = async (
  present: ReadonlyArray<string>,
  { home = '/w/home', layout = WORKTREE_LAYOUT }: WideOptions = {},
): Promise<LinkedWorld> => {
  const fs = new MemoryFileSystem({
    rootDir: '/w',
    home,
    xdg: '/w/home/.config',
    systemConfig: OUTSIDE_FILES.system,
  });
  const common = '/w/common';
  await fs.writeUtf8(`${common}/config`, '[core]\n\trepositoryformatversion = 0\n');
  await fs.writeUtf8(`${common}/HEAD`, 'ref: refs/heads/main\n');
  await fs.mkdir(`${common}/objects`);
  await fs.mkdir(`${common}/refs`);
  await fs.mkdir('/w/repo');
  await fs.writeUtf8('/w/admin/HEAD', 'ref: refs/heads/main\n');
  for (const path of present) await fs.writeUtf8(path, THEIRS);
  const repo = await openRepository(
    { cwd: layout.workDir ?? layout.gitDir },
    {
      fs,
      hash: new MemoryHashService('sha1'),
      compressor: new MemoryCompressor(),
      transport: new MemoryHttpTransport(),
      runtime: 'memory',
      layout,
      hashConfig: SHA1_CONFIG,
      deltaCache: createLruCache<ObjectContent>(1024),
    },
  );
  return { fs, repo };
};

/** Puts a link at `path`, over what stands there. */
export const linkAt = async (fs: MemoryFileSystem, path: string, to: string): Promise<void> => {
  if (await fs.exists(path)) await fs.rm(path);
  await fs.symlink(to, path);
};
