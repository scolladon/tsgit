import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  gitlinkHeadOf,
  probeGitlinkCheckout,
} from '../../../../../src/application/primitives/internal/gitlink-head.js';
import { pathTooLong, permissionDenied, TsgitError } from '../../../../../src/domain/error.js';
import { encodeEscaped } from '../../../../../src/domain/objects/encoding.js';
import type { FilePath } from '../../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileStat, FileSystem } from '../../../../../src/ports/file-system.js';

const HEAD_COMMIT = 'c'.repeat(40);
const ADMIN_COMMIT = 'd'.repeat(40);
const SUB = 'sub' as FilePath;

const guarded = (fs: FileSystem, allows: (path: string) => boolean): FileSystem =>
  new Proxy(fs, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        const [first] = args;
        if (typeof first === 'string' && !allows(first)) {
          return Promise.reject(permissionDenied(first));
        }
        return member.apply(target, args);
      };
    },
  });

/** As a confining adapter: the parent's filesystem cannot reach `outside`, only a worktree filesystem granted its roots can. */
const confiningOutside = (ctx: Context, outside: string): Context => {
  const rootsOf = (granted: string | ReadonlyArray<string>) => [granted].flat();
  return {
    ...ctx,
    fs: guarded(ctx.fs, (path) => !path.startsWith(outside)),
    worktreeFs: (granted) =>
      guarded(
        ctx.fs,
        (path) =>
          !path.startsWith(outside) || rootsOf(granted).some((root) => path.startsWith(root)),
      ),
  };
};

const layOutRepository = async (ctx: Context, gitDir: string, head: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${gitDir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.mkdir(`${gitDir}/objects`);
  await ctx.fs.mkdir(`${gitDir}/refs`);
  await ctx.fs.writeUtf8(`${gitDir}/refs/heads/main`, `${head}\n`);
};

/** No probe that answers for `lstat`: each one is asked through it. */
const ONLY_LSTAT = { tryLstat: undefined, lstatIfReachable: undefined };

const failingLstatOf = (base: Context, leaf: string, failure: unknown): Context => {
  const lstat = async (path: string) => {
    if (path.endsWith(leaf)) throw failure;
    return base.fs.lstat(path);
  };
  return {
    ...base,
    fs: Object.assign(Object.create(base.fs), { ...ONLY_LSTAT, lstat }),
  } as Context;
};

const failingLstatOfDotGit = (failure: unknown): Context =>
  failingLstatOf(createMemoryContext(), '/sub/.git', failure);

const MIB = 1 << 20;
const DOT_GIT_OF_SUB = '/sub/.git';

const asDotGit = (stat: FileStat, overrides: Partial<FileStat>): FileStat => ({
  ...stat,
  ...overrides,
});

/** `sub/.git` as the kernel reports it, whatever the memory filesystem holds there; the file is never read when it is not a regular one. */
const reportingDotGit = (
  ctx: Context,
  reported: {
    readonly lstat?: Partial<FileStat>;
    readonly stat?: Partial<FileStat>;
    readonly forbidRead?: boolean;
  },
): Context => {
  const reporting =
    (method: 'lstat' | 'stat', overrides: Partial<FileStat> | undefined) =>
    async (path: string) => {
      const real = await ctx.fs[method](path);
      return path.endsWith(DOT_GIT_OF_SUB) && overrides !== undefined
        ? asDotGit(real, overrides)
        : real;
    };
  const readUtf8 = async (path: string) => {
    if (
      path.endsWith(DOT_GIT_OF_SUB) &&
      (reported.forbidRead === true ||
        (reported.lstat?.isFile !== true && reported.stat?.isFile !== true))
    ) {
      throw new Error(`read ${path}`);
    }
    return ctx.fs.readUtf8(path);
  };
  const fs = Object.assign(Object.create(ctx.fs), {
    ...ONLY_LSTAT,
    lstat: reporting('lstat', reported.lstat),
    stat: reporting('stat', reported.stat),
    readUtf8,
  });
  return { ...ctx, fs } as Context;
};

const WHOLE_READS = ['read', 'readUtf8', 'tryReadUtf8', 'openWithNoFollow'] as const;

/** Reads of `leaf` that take the whole file are refused, so only a bounded slice can answer. */
const refusingWholeReadsOf = (ctx: Context, leaf: string): Context => {
  const refusing = Object.fromEntries(
    WHOLE_READS.map((method) => [
      method,
      async (path: string, ...rest: unknown[]) => {
        if (path.endsWith(leaf)) throw new Error(`whole read of ${path}`);
        return (ctx.fs[method] as (...args: unknown[]) => Promise<unknown>).call(
          ctx.fs,
          path,
          ...rest,
        );
      },
    ]),
  );
  return { ...ctx, fs: Object.assign(Object.create(ctx.fs), refusing) } as Context;
};

// The longest HEAD line that can name a ref: PATH_MAX for the name plus `ref: `.
const HEAD_READ_BOUND = 4096 + 'ref: '.length;

const NOT_A_REGULAR_FILE = { isFile: false, isDirectory: false, isSymbolicLink: false };

describe('gitlinkHeadOf', () => {
  describe('Given a context without a work tree', () => {
    describe('When a gitlink head is asked', () => {
      it('Then the work tree is required by add', async () => {
        // Arrange
        const base = createMemoryContext();
        const ctx = {
          ...base,
          layout: { ...base.layout, workDir: undefined },
        } as unknown as Context;
        const sut = gitlinkHeadOf;

        // Act
        const outcome = sut(ctx, SUB);

        // Assert
        const err = await outcome.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TsgitError);
        expect((err as TsgitError).data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'add' });
      });
    });
  });

  describe('Given a gitfile leading to a repository the parent filesystem cannot reach', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the head is read through the filesystem granted for that repository', async () => {
        // Arrange
        const base = createMemoryContext();
        const away = `${base.layout.workDir}/away`;
        await layOutRepository(base, `${away}/module`, HEAD_COMMIT);
        await base.fs.writeUtf8(`${base.layout.workDir}/sub/.git`, `gitdir: ${away}/module\n`);
        const ctx = confiningOutside(base, away);
        const sut = gitlinkHeadOf;

        // Act
        const head = await sut(ctx, SUB);

        // Assert
        expect(head).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a linked worktree whose common dir the parent filesystem cannot reach', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the common dir is read through the filesystem granted for it', async () => {
        // Arrange
        const base = createMemoryContext();
        const { gitDir, workDir } = base.layout;
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../.git/admin\n');
        await base.fs.writeUtf8(`${gitDir}/admin/HEAD`, 'ref: refs/heads/main\n');
        await base.fs.writeUtf8(`${gitDir}/admin/commondir`, '../common\n');
        await layOutRepository(base, `${gitDir}/common`, HEAD_COMMIT);
        const ctx = confiningOutside(base, `${gitDir}/common`);
        const sut = gitlinkHeadOf;

        // Act
        const head = await sut(ctx, SUB);

        // Assert
        expect(head).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a .git symlink to a gitfile', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the gitfile is followed to its repository', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir, workDir } = ctx.layout;
        await layOutRepository(ctx, `${gitDir}/modules/sub`, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${workDir}/sub/gitfile`, 'gitdir: ../.git/modules/sub\n');
        await ctx.fs.symlink('gitfile', `${workDir}/sub/.git`);
        const sut = gitlinkHeadOf;

        // Act
        const head = await sut(ctx, SUB);

        // Assert
        expect(head).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a gitfile naming a repository whose path holds a byte outside UTF-8', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the repository is found under the escape of that byte', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir, workDir } = ctx.layout;
        await layOutRepository(ctx, `${gitDir}/modules/s\udce9`, HEAD_COMMIT);
        await ctx.fs.write(
          `${workDir}/sub/.git`,
          Buffer.from('gitdir: ../.git/modules/s\xe9\n', 'latin1'),
        );
        const sut = gitlinkHeadOf;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a HEAD naming a packed branch whose name holds a byte outside UTF-8', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it is the commit of that branch', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const gitDir = `${ctx.layout.workDir}/sub/.git`;
        const rawCommit = 'e'.repeat(40);
        await layOutRepository(ctx, gitDir, HEAD_COMMIT);
        await ctx.fs.write(`${gitDir}/HEAD`, Buffer.from('ref: refs/heads/caf\xe9\n', 'latin1'));
        await ctx.fs.write(
          `${gitDir}/packed-refs`,
          Buffer.from(`${rawCommit} refs/heads/caf\xe9\n`, 'latin1'),
        );
        const sut = gitlinkHeadOf;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBe(rawCommit);
      });
    });
  });

  describe('Given the probe of .git ending in a refusal that is not a missing file', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the refusal surfaces', async () => {
        // Arrange
        const ctx = failingLstatOfDotGit(permissionDenied('sub/.git'));
        const sut = gitlinkHeadOf;

        // Act
        const err = await sut(ctx, SUB).catch((e: unknown) => e);

        // Assert
        expect(err).toBeInstanceOf(TsgitError);
        expect((err as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: 'sub/.git' });
      });
    });
  });

  describe('Given the probe of .git ending in a failure that is no tsgit error', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the failure surfaces', async () => {
        // Arrange
        const ctx = failingLstatOfDotGit(new Error('disk on fire'));
        const sut = gitlinkHeadOf;

        // Act
        const err = await sut(ctx, SUB).catch((e: unknown) => e);

        // Assert
        expect((err as Error).message).toBe('disk on fire');
      });
    });
  });

  describe('Given a commondir the filesystem refuses to read', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the refusal surfaces', async () => {
        // Arrange
        const base = createMemoryContext();
        const { gitDir, workDir } = base.layout;
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../.git/admin\n');
        await base.fs.writeUtf8(`${gitDir}/admin/HEAD`, 'ref: refs/heads/main\n');
        await base.fs.writeUtf8(`${gitDir}/admin/commondir`, '../common\n');
        await layOutRepository(base, `${gitDir}/common`, HEAD_COMMIT);
        const ctx = { ...base, fs: guarded(base.fs, (path) => !path.endsWith('/admin/commondir')) };
        const sut = gitlinkHeadOf;

        // Act
        const err = await sut(ctx, SUB).catch((e: unknown) => e);

        // Assert
        expect(err).toBeInstanceOf(TsgitError);
        expect((err as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: `${gitDir}/admin/commondir`,
        });
      });
    });
  });

  describe('Given the probe of HEAD ending in a failure that is no tsgit error', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the failure surfaces', async () => {
        // Arrange
        const base = createMemoryContext();
        await layOutRepository(base, `${base.layout.workDir}/sub/.git`, HEAD_COMMIT);
        const ctx = failingLstatOf(base, '/sub/.git/HEAD', new Error('disk on fire'));
        const sut = gitlinkHeadOf;

        // Act
        const err = await sut(ctx, SUB).catch((e: unknown) => e);

        // Assert
        expect((err as Error).message).toBe('disk on fire');
      });
    });
  });
});

/** Two repositories: one where the kernel lands, the other where the text of `x/lnk/..` points. */
const layOutClimb = async (ctx: Context, real: string, decoy: string): Promise<void> => {
  await layOutRepository(ctx, real, HEAD_COMMIT);
  await layOutRepository(ctx, decoy, ADMIN_COMMIT);
};

const INTO_THE_UNKNOWN: ReadonlyArray<{
  readonly given: string;
  readonly at: FilePath;
  readonly pointer: (away: string) => string;
  readonly kind: string;
}> = [
  { given: 'names it plainly', at: SUB, pointer: (away) => `${away}/module`, kind: 'repository' },
  {
    given: 'climbs on its way',
    at: SUB,
    pointer: (away) => `${away}/d/../module`,
    kind: 'broken',
  },
  {
    given: 'climbs after a dot only',
    at: SUB,
    pointer: () => './../away/module',
    kind: 'repository',
  },
  {
    given: 'climbs twice before any name',
    at: 'a/sub' as FilePath,
    pointer: () => '../../away/module',
    kind: 'repository',
  },
];

describe('a pointer whose .. follows a link', () => {
  describe.each([
    { given: 'relative', spelled: () => '../m/lnk/../../out/repo' },
    { given: 'absolute', spelled: (workDir: string) => `${workDir}/m/lnk/../../out/repo` },
  ])('Given a $given gitdir line that climbs out of a linked directory', ({ spelled }) => {
    describe('When the gitlink head is asked', () => {
      it('Then it is the head of the repository the link leads to', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { workDir } = ctx.layout as { readonly workDir: string };
        await ctx.fs.mkdir(`${workDir}/x/y/z`);
        await ctx.fs.symlink('../x/y/z', `${workDir}/m/lnk`);
        await layOutClimb(ctx, `${workDir}/x/out/repo`, `${workDir}/out/repo`);
        await ctx.fs.writeUtf8(`${workDir}/sub/.git`, `gitdir: ${spelled(workDir)}\n`);
        const sut = gitlinkHeadOf;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a .git link that climbs out of a linked directory', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it is the head of the repository the link leads to', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { workDir } = ctx.layout;
        await ctx.fs.mkdir(`${workDir}/x/y/z`);
        await ctx.fs.mkdir(`${workDir}/sub`);
        await ctx.fs.symlink('x/y/z', `${workDir}/lnk`);
        await layOutClimb(ctx, `${workDir}/x/y/repo`, `${workDir}/repo`);
        await ctx.fs.symlink('../lnk/../repo', `${workDir}/sub/.git`);
        const sut = gitlinkHeadOf;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a commondir that climbs out of a linked directory', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the branch is read in the directory the link leads to', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { workDir, gitDir } = ctx.layout;
        await ctx.fs.mkdir(`${workDir}/x/y/z`);
        await ctx.fs.symlink('../../x/y/z', `${gitDir}/admin/l`);
        await layOutClimb(ctx, `${workDir}/x/y/common`, `${gitDir}/admin/common`);
        await ctx.fs.writeUtf8(`${gitDir}/admin/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.writeUtf8(`${gitDir}/admin/commondir`, 'l/../common\n');
        await ctx.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../.git/admin\n');
        const sut = gitlinkHeadOf;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBe(HEAD_COMMIT);
      });
    });
  });

  describe.each([
    { given: 'a missing directory', through: 'nowhere' },
    { given: 'a file', through: 'k' },
    { given: 'a file named through a link', through: 'to-k' },
  ])('Given a gitdir line that climbs out of $given', ({ through }) => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, though its text alone names a repository', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { workDir } = ctx.layout;
        await ctx.fs.writeUtf8(`${workDir}/k`, 'k\n');
        await ctx.fs.symlink('k', `${workDir}/to-k`);
        await layOutRepository(ctx, `${workDir}/repo`, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${workDir}/sub/.git`, `gitdir: ../${through}/../repo\n`);
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe.each(INTO_THE_UNKNOWN)(
    'Given a directory the file system tells nothing of and a gitdir line that $given',
    ({ at, pointer, kind }) => {
      describe('When the checkout is probed', () => {
        it(`Then it is ${kind}`, async () => {
          // Arrange
          const base = createMemoryContext();
          const away = `${base.layout.workDir}/away`;
          await layOutRepository(base, `${away}/module`, HEAD_COMMIT);
          await base.fs.mkdir(`${away}/d`);
          await base.fs.writeUtf8(
            `${base.layout.workDir}/${at}/.git`,
            `gitdir: ${pointer(away)}\n`,
          );
          const sut = probeGitlinkCheckout;

          // Act
          const result = await sut(confiningOutside(base, away), at);

          // Assert
          expect(result.kind).toBe(kind);
        });
      });
    },
  );

  describe('Given a gitdir line longer than any path', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.writeUtf8(`${base.layout.workDir}/sub/.git`, 'gitdir: ../long/name\n');
        const ctx = failingLstatOf(base, '/long', pathTooLong('long' as FilePath));
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });
});

const BROKEN = { kind: 'broken', via: 'gitfile', shown: 'sub/.git' };

/** As a host that refuses a path of more than `limit` bytes before it looks at a name of it. */
const takingPathsUpTo = (ctx: Context, limit: number): Context => {
  const stat = async (path: string) => {
    if (encodeEscaped(path).length > limit) throw pathTooLong(path as FilePath);
    return ctx.fs.stat(path);
  };
  return { ...ctx, fs: Object.assign(Object.create(ctx.fs), { stat }) } as Context;
};

/** As the Node adapter over a directory it may not search: its metadata refuses, its roots cannot be made. */
const unsearchable = (ctx: Context, refusal: (path: string) => TsgitError): Context => {
  const barred = `${ctx.layout.workDir}/barred/`;
  const refused = (path: string) =>
    path.startsWith(barred) ? Promise.reject(refusal(path)) : undefined;
  const fs = Object.assign(Object.create(ctx.fs), {
    lstat: (path: string) => refused(path) ?? ctx.fs.lstat(path),
    stat: (path: string) => refused(path) ?? ctx.fs.stat(path),
    readlink: (path: string) => refused(path) ?? ctx.fs.readlink(path),
  });
  return {
    ...ctx,
    alternatePathProbe: () => fs,
    worktreeFs: (granted: string | ReadonlyArray<string>) => {
      if ([granted].flat().some((root) => root.startsWith(barred))) {
        throw new Error('EACCES: permission denied, realpath');
      }
      return ctx.fs;
    },
  } as Context;
};

/** `l1` leads to `target` and every next link to the one before it. */
const chainOf = async (ctx: Context, length: number, target: string): Promise<void> => {
  for (let at = 1; at <= length; at++) {
    await ctx.fs.symlink(at === 1 ? target : `l${at - 1}`, `${ctx.layout.workDir}/l${at}`);
  }
};

const UNSEARCHABLE: ReadonlyArray<{
  readonly given: string;
  readonly refusal: (path: string) => TsgitError;
}> = [
  { given: 'a directory that may not be searched', refusal: (at) => permissionDenied(at) },
  { given: 'a name no directory can hold', refusal: (at) => pathTooLong(at as FilePath) },
];

// Git opens `sub/<line>/objects`, or `<line>/objects` for an absolute one.
const AS_GIT_OPENS: ReadonlyArray<{
  readonly given: string;
  readonly line: (workDir: string) => string;
  readonly opened: (line: string) => string;
}> = [
  {
    given: 'relative',
    line: () => `../r\udce9po${'/'.repeat(100)}`,
    opened: (line) => `sub/${line}/objects`,
  },
  {
    given: 'absolute',
    line: (workDir) => `${workDir}/r\udce9po${'/'.repeat(100)}`,
    opened: (line) => `${line}/objects`,
  },
];

const LENGTHS: ReadonlyArray<{
  readonly than: string;
  readonly spare: number;
  readonly kind: string;
}> = [
  { than: 'as long as the host takes', spare: 0, kind: 'repository' },
  { than: 'a byte longer than the host takes', spare: -1, kind: 'broken' },
];

const CHAINS: ReadonlyArray<{
  readonly given: string;
  readonly links: number;
  readonly target: string;
  readonly line: string;
  readonly kind: string;
}> = [
  { given: 'a few links', links: 3, target: 'repo', line: '../l3', kind: 'repository' },
  {
    given: 'more links than the host follows',
    links: 45,
    target: 'repo',
    line: '../l45',
    kind: 'broken',
  },
  {
    given: 'a few links it climbs out of',
    links: 3,
    target: 'd/e',
    line: '../l3/../../repo',
    kind: 'repository',
  },
  {
    given: 'more links than the host follows and climbs out of them',
    links: 45,
    target: 'd/e',
    line: '../l45/../../repo',
    kind: 'broken',
  },
];

describe('a pointer the host refuses as it is spelled', () => {
  describe.each(AS_GIT_OPENS)('Given a $given gitdir line', ({ line, opened }) => {
    describe.each(LENGTHS)('When git opens it with a path $than', ({ spare, kind }) => {
      it(`Then the checkout is ${kind}`, async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { workDir } = ctx.layout as { readonly workDir: string };
        const spelled = line(workDir);
        await layOutRepository(ctx, `${workDir}/r\udce9po`, HEAD_COMMIT);
        await ctx.fs.write(`${workDir}/sub/.git`, encodeEscaped(`gitdir: ${spelled}\n`));
        const limit = encodeEscaped(opened(spelled)).length + spare;
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(takingPathsUpTo(ctx, limit), SUB);

        // Assert
        expect(result.kind).toBe(kind);
      });
    });
  });

  describe.each(CHAINS)('Given a gitdir line through $given', ({ links, target, line, kind }) => {
    describe('When the checkout is probed', () => {
      it(`Then it is ${kind}`, async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        await base.fs.mkdir(`${workDir}/d/e`);
        await layOutRepository(base, `${workDir}/repo`, HEAD_COMMIT);
        await chainOf(base, links, target);
        await base.fs.writeUtf8(`${workDir}/sub/.git`, `gitdir: ${line}\n`);
        const ctx: Context = { ...base, symlinkHopLimit: 100 };
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result.kind).toBe(kind);
      });
    });
  });

  describe.each(UNSEARCHABLE)('Given $given', ({ refusal }) => {
    describe('When a gitdir line leads into it', () => {
      it('Then the checkout is broken', async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        await layOutRepository(base, `${workDir}/barred/repo`, HEAD_COMMIT);
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../barred/repo\n');
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(unsearchable(base, refusal), SUB);

        // Assert
        expect(result).toEqual(BROKEN);
      });
    });

    describe('When a commondir leads into it', () => {
      it('Then the checkout is broken', async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        await layOutRepository(base, `${workDir}/barred/repo`, HEAD_COMMIT);
        await layOutRepository(base, `${workDir}/repo`, HEAD_COMMIT);
        await base.fs.writeUtf8(`${workDir}/repo/commondir`, '../barred/repo\n');
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../repo\n');
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(unsearchable(base, refusal), SUB);

        // Assert
        expect(result).toEqual(BROKEN);
      });
    });
  });

  describe('Given a probe that ends in a failure that is no tsgit error', () => {
    describe('When a gitdir line goes through a link', () => {
      it('Then the failure surfaces', async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        await layOutRepository(base, `${workDir}/repo`, HEAD_COMMIT);
        await chainOf(base, 1, 'repo');
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../l1\n');
        const failure = new Error('disk on fire');
        const stat = async () => {
          throw failure;
        };
        const ctx: Context = {
          ...base,
          alternatePathProbe: () => Object.assign(Object.create(base.fs), { stat }),
        };
        const sut = probeGitlinkCheckout;

        // Act
        const caught = await sut(ctx, SUB).catch((error: unknown) => error);

        // Assert
        expect(caught).toBe(failure);
      });
    });
  });
});

/** How `sub` names the repository that `link` leads to. */
const THROUGH_A_LINK: ReadonlyArray<{
  readonly given: string;
  readonly layOut: (ctx: Context, link: string) => Promise<void>;
  readonly answer: string;
  readonly expected: object;
}> = [
  {
    given: 'a gitdir line',
    layOut: (ctx, link) => ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.git`, `gitdir: ${link}\n`),
    answer: 'it is broken',
    expected: BROKEN,
  },
  {
    given: 'a commondir',
    layOut: async (ctx, link) => {
      const admin = `${ctx.layout.workDir}/admin`;
      await layOutRepository(ctx, admin, ADMIN_COMMIT);
      await ctx.fs.writeUtf8(`${admin}/commondir`, `${link}\n`);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.git`, 'gitdir: ../admin\n');
    },
    answer: 'it is broken',
    expected: BROKEN,
  },
  {
    given: 'a .git link',
    layOut: (ctx, link) => ctx.fs.symlink(link, `${ctx.layout.workDir}/sub/.git`),
    answer: 'nothing is checked out',
    expected: { kind: 'none' },
  },
];

describe('a repository whose real path cannot be walked, though the host opens it', () => {
  describe.each(THROUGH_A_LINK)('Given $given through more links than git follows', (row) => {
    describe('When the checkout is probed', () => {
      it(`Then ${row.answer}`, async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        await layOutRepository(base, `${workDir}/repo`, HEAD_COMMIT);
        await chainOf(base, 4, 'repo');
        await row.layOut(base, `${workDir}/l4`);
        const ctx: Context = { ...base, symlinkHopLimit: 2 };
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toEqual(row.expected);
      });
    });
  });

  describe.each(THROUGH_A_LINK)(
    'Given $given through a link to a directory whose real path is too long',
    (row) => {
      describe('When the checkout is probed', () => {
        it(`Then ${row.answer}`, async () => {
          // Arrange
          const base = createMemoryContext();
          const { workDir } = base.layout;
          await layOutRepository(base, `${workDir}/deep/repo`, HEAD_COMMIT);
          await chainOf(base, 1, 'deep/repo');
          await row.layOut(base, `${workDir}/l1`);
          const ctx = failingLstatOf(base, '/deep/repo', pathTooLong('deep/repo' as FilePath));
          const sut = probeGitlinkCheckout;

          // Act
          const result = await sut(ctx, SUB);

          // Assert
          expect(result).toEqual(row.expected);
        });
      });
    },
  );
});

describe('the walk of a gitdir line', () => {
  describe('Given a gitdir line through a link', () => {
    describe('When the context of the checkout is asked', () => {
      it('Then its git directory is the real one', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { workDir } = ctx.layout;
        await layOutRepository(ctx, `${workDir}/repo`, HEAD_COMMIT);
        await chainOf(ctx, 1, 'repo');
        await ctx.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../l1\n');
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        const context = result.kind === 'repository' ? await result.context() : undefined;
        expect(context?.layout.gitDir).toBe(`${workDir}/repo`);
      });
    });
  });

  describe('Given a name on its way whose look-up fails with an error that is no tsgit error', () => {
    describe('When the checkout is probed', () => {
      it('Then the failure surfaces', async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        await layOutRepository(base, `${workDir}/m/repo`, HEAD_COMMIT);
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../m/repo\n');
        const failure = new Error('disk on fire');
        const sut = probeGitlinkCheckout;

        // Act
        const caught = await sut(failingLstatOf(base, '/m', failure), SUB).catch(
          (error: unknown) => error,
        );

        // Assert
        expect(caught).toBe(failure);
      });
    });
  });

  describe('Given a commondir that climbs within a directory the file system tells nothing of', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, though its text alone names a repository', async () => {
        // Arrange
        const base = createMemoryContext();
        const { workDir } = base.layout;
        const away = `${workDir}/away`;
        await layOutRepository(base, `${away}/common`, HEAD_COMMIT);
        await base.fs.mkdir(`${away}/d`);
        await layOutRepository(base, `${workDir}/admin`, ADMIN_COMMIT);
        await base.fs.writeUtf8(`${workDir}/admin/commondir`, `${away}/d/../common\n`);
        await base.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../admin\n');
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(confiningOutside(base, away), SUB);

        // Assert
        expect(result).toEqual(BROKEN);
      });
    });
  });
});

describe('probeGitlinkCheckout', () => {
  describe('Given no .git at the path', () => {
    describe('When the checkout is probed', () => {
      it('Then it is none', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'none' });
      });
    });
  });

  describe.each([
    { given: 'a dangling .git symlink', target: 'nowhere' },
    { given: 'a .git symlink that ends beneath a file', target: '../k/x' },
  ])('Given $given', ({ target }) => {
    describe('When the checkout is probed', () => {
      it('Then it is none', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/k`, 'k\n');
        await ctx.fs.symlink(target, `${ctx.layout.workDir}/sub/.git`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'none' });
      });
    });
  });

  describe('Given a repository checked out at the path', () => {
    describe('When the checkout is probed', () => {
      it('Then it is a repository whose head is the branch id', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutRepository(ctx, `${ctx.layout.workDir}/sub/.git`, HEAD_COMMIT);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
        const head = checkout.kind === 'repository' ? await checkout.head() : undefined;
        expect(head).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a gitfile that does not parse', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, shown as the .git path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.git`, 'garbage\n');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'unparsed-gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a .git directory whose HEAD is garbage', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, shown as the .git path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        await layOutRepository(ctx, dotGit, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, 'garbage\n');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'directory', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a gitfile to an admin dir whose commondir holds zero bytes', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, shown as the gitfile path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir, workDir } = ctx.layout;
        await layOutRepository(ctx, `${gitDir}/modules/sub`, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${gitDir}/modules/sub/commondir`, '');
        await ctx.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../.git/modules/sub\n');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a .git directory without objects', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, shown as the .git path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.mkdir(`${dotGit}/refs`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'directory', shown: 'sub/.git' });
      });
    });
  });
});

describe('a .git beneath a file', () => {
  describe.each([
    { given: 'a file at the path', file: 'x/sub' },
    { given: 'a file at the parent of the path', file: 'x' },
  ])('Given $given', ({ file }) => {
    describe('When the checkout is probed', () => {
      it('Then nothing is checked out', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${file}`, 'mine\n');
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, 'x/sub' as FilePath);

        // Assert
        expect(result).toEqual({ kind: 'none' });
      });
    });
  });
});

describe('a .git that is neither a directory nor a regular file', () => {
  describe('Given a .git that is a FIFO', () => {
    describe('When the checkout is probed', () => {
      it('Then it is none and the file is never read', async () => {
        // Arrange
        const memory = createMemoryContext();
        await memory.fs.writeUtf8(`${memory.layout.workDir}/sub/.git`, 'gitdir: ../elsewhere\n');
        const ctx = reportingDotGit(memory, { lstat: NOT_A_REGULAR_FILE });
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'none' });
      });
    });
  });

  describe('Given a .git symlink to a FIFO or a device', () => {
    describe('When the checkout is probed', () => {
      it('Then it is none and the target is never read', async () => {
        // Arrange
        const memory = createMemoryContext();
        await memory.fs.writeUtf8(`${memory.layout.workDir}/sub/target`, 'x\n');
        await memory.fs.symlink('target', `${memory.layout.workDir}/sub/.git`);
        const ctx = reportingDotGit(memory, { stat: NOT_A_REGULAR_FILE });
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'none' });
      });
    });
  });

  describe('Given a tracked gitlink whose .git is a FIFO', () => {
    describe('When the gitlink head is asked', () => {
      it('Then nothing is checked out', async () => {
        // Arrange
        const memory = createMemoryContext();
        await memory.fs.writeUtf8(`${memory.layout.workDir}/sub/.git`, 'x\n');
        const ctx = reportingDotGit(memory, { lstat: NOT_A_REGULAR_FILE });
        const sut = gitlinkHeadOf;

        // Act
        const head = await sut(ctx, SUB);

        // Assert
        expect(head).toBeUndefined();
      });
    });
  });
});

describe('a .git file past the size git reads', () => {
  const layOutPointer = async (memory: Context): Promise<void> => {
    await layOutRepository(memory, `${memory.layout.gitDir}/modules/sub`, HEAD_COMMIT);
    await memory.fs.writeUtf8(`${memory.layout.workDir}/sub/.git`, 'gitdir: ../.git/modules/sub\n');
  };

  describe('Given a gitfile of exactly 1 MiB', () => {
    describe('When the checkout is probed', () => {
      it('Then it is still read as a gitfile', async () => {
        // Arrange
        const memory = createMemoryContext();
        await layOutPointer(memory);
        const ctx = reportingDotGit(memory, { lstat: { isFile: true, size: MIB } });
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
      });
    });
  });

  describe('Given a gitfile of 1 MiB and a byte', () => {
    describe('When the checkout is probed', () => {
      it('Then it is oversized, shown as the .git path, and never read', async () => {
        // Arrange
        const memory = createMemoryContext();
        await layOutPointer(memory);
        const ctx = reportingDotGit(memory, {
          lstat: { isFile: true, size: MIB + 1 },
          forbidRead: true,
        });
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'oversized', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a .git symlink to a file of 1 MiB and a byte', () => {
    describe('When the checkout is probed', () => {
      it('Then it is oversized, shown as the .git path', async () => {
        // Arrange
        const memory = createMemoryContext();
        await memory.fs.writeUtf8(`${memory.layout.workDir}/sub/target`, 'x\n');
        await memory.fs.symlink('target', `${memory.layout.workDir}/sub/.git`);
        const ctx = reportingDotGit(memory, {
          stat: { isFile: true, size: MIB + 1 },
          forbidRead: true,
        });
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'oversized', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a tracked gitlink whose .git is 1 MiB and a byte', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses with GITFILE_TOO_LARGE at the .git path', async () => {
        // Arrange
        const memory = createMemoryContext();
        await layOutPointer(memory);
        const ctx = reportingDotGit(memory, {
          lstat: { isFile: true, size: MIB + 1 },
          forbidRead: true,
        });
        const sut = gitlinkHeadOf;

        // Act
        const err = await sut(ctx, SUB).catch((e: unknown) => e);

        // Assert
        expect((err as TsgitError).data).toEqual({ code: 'GITFILE_TOO_LARGE', path: 'sub/.git' });
      });
    });
  });
});

describe('a nested repository whose commondir and HEAD git reads in bounded buffers', () => {
  const MAX_PATH_BYTES = 4096;
  const encoder = new TextEncoder();

  const layOutLinked = async (
    ctx: Context,
    commondir: string,
  ): Promise<{ readonly gitDir: string }> => {
    const { gitDir, workDir } = ctx.layout;
    await ctx.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../.git/admin\n');
    await ctx.fs.writeUtf8(`${gitDir}/admin/HEAD`, 'ref: refs/heads/main\n');
    await ctx.fs.write(`${gitDir}/admin/commondir`, encoder.encode(commondir));
    await layOutRepository(ctx, `${gitDir}/common`, HEAD_COMMIT);
    return { gitDir };
  };

  describe('Given a commondir naming the common dir then padded with NULs past any path length', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the name stops at the first NUL and the file is never read whole', async () => {
        // Arrange
        const memory = createMemoryContext();
        await layOutLinked(memory, `../common\0${'\0'.repeat(MAX_PATH_BYTES * 2)}`);
        const ctx = refusingWholeReadsOf(memory, '/admin/commondir');
        const sut = gitlinkHeadOf;

        // Act
        const head = await sut(ctx, SUB);

        // Assert
        expect(head).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a commondir whose name holds a byte outside UTF-8', () => {
    describe.each([
      ['ended by a newline', '../common\xe9\n'],
      ['ended by a NUL', '../common\xe9\0'],
    ])('When the gitlink head is asked and the name is %s', (_ending, commondir) => {
      it('Then the common dir is found under the escape of that byte', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir } = await layOutLinked(ctx, '../common\n');
        await ctx.fs.write(`${gitDir}/admin/commondir`, Buffer.from(commondir, 'latin1'));
        await layOutRepository(ctx, `${gitDir}/common\udce9`, ADMIN_COMMIT);
        const sut = gitlinkHeadOf;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBe(ADMIN_COMMIT);
      });
    });
  });

  describe('Given a commondir that opens with a byte order mark', () => {
    describe('When the checkout is probed', () => {
      it('Then the mark stays part of the name and no repository is found', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutLinked(ctx, '\ufeff../common\n');
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a commondir that loops, in a directory with objects and refs of its own', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, the directory does not stand in for the common one', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir } = await layOutLinked(ctx, 'loop\n');
        await layOutRepository(ctx, `${gitDir}/admin`, ADMIN_COMMIT);
        await ctx.fs.symlink('loop', `${gitDir}/admin/loop`);
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a commondir a byte past the gitfile size cap, in a directory with objects and refs of its own', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken, the directory does not stand in for the common one', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir } = await layOutLinked(ctx, '/'.repeat(MIB + 1));
        await layOutRepository(ctx, `${gitDir}/admin`, ADMIN_COMMIT);
        const sut = probeGitlinkCheckout;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toEqual(BROKEN);
      });
    });
  });

  describe('Given a commondir that opens with a NUL', () => {
    describe('When the gitlink head is asked', () => {
      it('Then the admin dir is the common dir', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { gitDir } = await layOutLinked(ctx, '\0../common');
        await layOutRepository(ctx, `${gitDir}/admin`, ADMIN_COMMIT);
        const sut = gitlinkHeadOf;

        // Act
        const head = await sut(ctx, SUB);

        // Assert
        expect(head).toBe(ADMIN_COMMIT);
      });
    });
  });

  describe('Given a commondir whose newline precedes a NUL', () => {
    describe('When the checkout is probed', () => {
      it('Then the newline stays part of the name and no repository is found', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutLinked(ctx, '../common\n\0');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a NUL-free commondir of exactly the path length bound', () => {
    describe('When the checkout is probed', () => {
      it('Then it names the common dir', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const name = `../common${'/.'.repeat((MAX_PATH_BYTES - 9 - 1) / 2)}/`;
        await layOutLinked(ctx, name);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(name).toHaveLength(MAX_PATH_BYTES - 0);
        expect(checkout.kind).toBe('repository');
      });
    });
  });

  describe('Given a NUL-free commondir a byte past the path length bound', () => {
    describe('When the checkout is probed', () => {
      it('Then it names the common dir as git reads the file whole', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutLinked(ctx, `../common${'/.'.repeat((MAX_PATH_BYTES - 10) / 2)}//`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
      });
    });
  });

  describe('Given a NUL-free commondir of exactly the gitfile size cap', () => {
    describe('When the checkout is probed', () => {
      it('Then it names the common dir', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const prefix = '../common';
        await layOutLinked(ctx, `${prefix}${'/.'.repeat((MIB - prefix.length - 1) / 2)}/`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
      });
    });
  });

  describe('Given a NUL-free commondir a byte past the gitfile size cap', () => {
    describe('When the checkout is probed', () => {
      it('Then it can name no repository and is broken', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const prefix = '../common';
        await layOutLinked(ctx, `${prefix}${'/.'.repeat((MIB - prefix.length - 1) / 2)}//`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'gitfile', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a HEAD whose first 255 bytes are valid and whose rest is enormous', () => {
    describe('When the checkout is probed and its head asked', () => {
      it('Then the repository is accepted, HEAD is never read whole, and no commit resolves as in git', async () => {
        // Arrange
        const memory = createMemoryContext();
        const dotGit = `${memory.layout.workDir}/sub/.git`;
        await layOutRepository(memory, dotGit, HEAD_COMMIT);
        await memory.fs.write(
          `${dotGit}/HEAD`,
          encoder.encode(`ref: refs/heads/main\n${'\0'.repeat(MAX_PATH_BYTES * 2)}`),
        );
        const ctx = refusingWholeReadsOf(memory, '/sub/.git/HEAD');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
        expect(checkout.kind === 'repository' && (await checkout.head())).toBeUndefined();
      });
    });
  });

  describe('Given a HEAD naming a branch then running past the read bound', () => {
    describe('When the checkout is probed and its head asked', () => {
      it('Then no commit resolves, the name is not cut to the judged prefix', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        const branch = `refs/heads/${'a'.repeat(239)}`;
        await layOutRepository(ctx, dotGit, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${dotGit}/${branch}`, `${HEAD_COMMIT}\n`);
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, `ref: ${branch}${'b'.repeat(5000)}`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
        expect(checkout.kind === 'repository' && (await checkout.head())).toBeUndefined();
      });
    });
  });

  describe('Given a HEAD that turns valid only after its 255th byte', () => {
    describe('When the checkout is probed', () => {
      it('Then it is broken as git reads no further', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        await layOutRepository(ctx, dotGit, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, `${' '.repeat(255)}ref: refs/heads/main\n`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout).toEqual({ kind: 'broken', via: 'directory', shown: 'sub/.git' });
      });
    });
  });

  describe('Given a HEAD naming a branch whose line is past 255 bytes', () => {
    describe('When the checkout is probed and its head asked', () => {
      it('Then the commit of that branch resolves', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        const branch = `refs/heads/${'b'.repeat(120)}/${'c'.repeat(150)}`;
        await layOutRepository(ctx, dotGit, HEAD_COMMIT);
        await ctx.fs.mkdir(`${dotGit}/${branch.slice(0, branch.lastIndexOf('/'))}`);
        await ctx.fs.writeUtf8(`${dotGit}/${branch}`, `${HEAD_COMMIT}\n`);
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, `ref: ${branch}\n`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind === 'repository' && (await checkout.head())).toBe(HEAD_COMMIT);
      });
    });
  });

  describe('Given a HEAD whose branch name fills the read bound exactly', () => {
    describe('When the checkout is probed and its head asked', () => {
      it('Then no commit resolves, the line is too long to name a ref', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        const branch = `refs/heads/${'a'.repeat(HEAD_READ_BOUND - 'ref: refs/heads/'.length)}`;
        await layOutRepository(ctx, dotGit, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${dotGit}/${branch}`, `${HEAD_COMMIT}\n`);
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, `ref: ${branch}`);
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
        expect(checkout.kind === 'repository' && (await checkout.head())).toBeUndefined();
      });
    });
  });
});

describe('a nested repository whose HEAD is a symlink', () => {
  const layOutLinkedHead = async (ctx: Context, target: string): Promise<void> => {
    const dotGit = `${ctx.layout.workDir}/sub/.git`;
    await ctx.fs.mkdir(`${dotGit}/objects`);
    await ctx.fs.mkdir(`${dotGit}/refs/heads`);
    await ctx.fs.writeUtf8(`${dotGit}/refs/heads/main`, `${HEAD_COMMIT}\n`);
    await ctx.fs.symlink(target, `${dotGit}/HEAD`);
  };

  describe('Given a link to a branch that does not exist', () => {
    describe('When the checkout is probed and its head asked', () => {
      it('Then it is a repository without a commit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutLinkedHead(ctx, 'refs/heads/gone');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind).toBe('repository');
        expect(checkout.kind === 'repository' && (await checkout.head())).toBeUndefined();
      });
    });
  });

  describe('Given a link to a branch', () => {
    describe('When the checkout is probed and its head asked', () => {
      it('Then the commit of that branch resolves', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutLinkedHead(ctx, 'refs/heads/main');
        const sut = probeGitlinkCheckout;

        // Act
        const checkout = await sut(ctx, SUB);

        // Assert
        expect(checkout.kind === 'repository' && (await checkout.head())).toBe(HEAD_COMMIT);
      });
    });
  });
});

describe('a gitlink whose .git leads to no valid repository', () => {
  const MAX_PATH_BYTES = 4096;
  const GITFILE_REFUSAL = { code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' };
  const DIRECTORY_REFUSAL = { code: 'NOT_A_REPOSITORY', path: 'sub/.git' };

  const refusalOf = async (ctx: Context): Promise<unknown> => {
    const sut = gitlinkHeadOf;
    const err = await sut(ctx, SUB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TsgitError);
    return (err as TsgitError).data;
  };

  const pointAtModule = async (ctx: Context): Promise<string> => {
    const { gitDir, workDir } = ctx.layout;
    await ctx.fs.writeUtf8(`${workDir}/sub/.git`, 'gitdir: ../.git/modules/sub\n');
    return `${gitDir}/modules/sub`;
  };

  describe('Given a gitfile whose target is missing', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses naming the gitfile', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await pointAtModule(ctx);

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(GITFILE_REFUSAL);
      });
    });
  });

  describe('Given a gitfile to a module whose HEAD is garbage', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses naming the gitfile', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const module = await pointAtModule(ctx);
        await layOutRepository(ctx, module, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${module}/HEAD`, 'garbage\n');

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(GITFILE_REFUSAL);
      });
    });
  });

  describe('Given a gitfile to a module without an objects directory', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses naming the gitfile', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const module = await pointAtModule(ctx);
        await ctx.fs.writeUtf8(`${module}/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.mkdir(`${module}/refs`);

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(GITFILE_REFUSAL);
      });
    });
  });

  describe('Given a gitfile to a module whose commondir holds zero bytes', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses naming the gitfile', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const module = await pointAtModule(ctx);
        await layOutRepository(ctx, module, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${module}/commondir`, '');

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(GITFILE_REFUSAL);
      });
    });
  });

  describe('Given a gitfile to a module whose commondir is too long to name a path', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses naming the gitfile', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const module = await pointAtModule(ctx);
        await layOutRepository(ctx, module, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${module}/commondir`, 'x'.repeat(MAX_PATH_BYTES + 1));

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(GITFILE_REFUSAL);
      });
    });
  });

  describe('Given a .git directory whose HEAD is garbage', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses as no repository, naming the directory', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const dotGit = `${ctx.layout.workDir}/sub/.git`;
        await layOutRepository(ctx, dotGit, HEAD_COMMIT);
        await ctx.fs.writeUtf8(`${dotGit}/HEAD`, 'garbage\n');

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(DIRECTORY_REFUSAL);
      });
    });
  });

  describe('Given a gitfile that does not parse', () => {
    describe('When the gitlink head is asked', () => {
      it('Then it refuses as no repository, naming the gitfile', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.git`, 'garbage\n');

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual(DIRECTORY_REFUSAL);
      });
    });
  });
});
