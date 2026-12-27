import { describe, expect, it, vi } from 'vitest';

import { TsgitError } from '../../../src/domain/error.js';
import { encode } from '../../../src/domain/objects/encoding.js';
import type { FileStat, FileSystem } from '../../../src/ports/file-system.js';
import { wrapFsValidator } from '../../../src/repository/wrap-fs-validator.js';

const stubFs = (): FileSystem =>
  ({
    read: vi.fn(async () => new Uint8Array(0)),
    readSlice: vi.fn(async () => new Uint8Array(0)),
    readUtf8: vi.fn(async () => ''),
    write: vi.fn(async () => {}),
    writeExclusive: vi.fn(async () => {}),
    writeUtf8: vi.fn(async () => {}),
    append: vi.fn(async () => {}),
    exists: vi.fn(async () => true),
    stat: vi.fn(async () => ({})),
    lstat: vi.fn(async () => ({})),
    readdir: vi.fn(async () => []),
    mkdir: vi.fn(async () => {}),
    rm: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    readlink: vi.fn(async () => ''),
    symlink: vi.fn(async () => {}),
    chmod: vi.fn(async () => {}),
    rmRecursive: vi.fn(async () => {}),
    openWithNoFollow: vi.fn(async () => ({})),
  }) as unknown as FileSystem;

const expectOutside = async (fn: () => Promise<unknown>): Promise<void> => {
  try {
    await fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(TsgitError);
    expect((err as TsgitError).data.code).toBe('PATHSPEC_OUTSIDE_REPO');
  }
};

describe('wrapFsValidator — multiple roots', () => {
  describe('Given two containment roots', () => {
    describe('When a path under the second root is read', () => {
      it('Then it delegates without throwing', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, ['/repo/.git', '/elsewhere/wt']);

        // Act + Assert
        await expect(sut.read('/elsewhere/wt/file')).resolves.toBeInstanceOf(Uint8Array);
        await expect(sut.read('/repo/.git/objects/x')).resolves.toBeInstanceOf(Uint8Array);
      });
    });

    describe('When a path under neither root is read', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, ['/repo/.git', '/elsewhere/wt']);

        // Act + Assert
        await expectOutside(() => sut.read('/etc/passwd'));
      });
    });
  });
});

describe('wrapFsValidator — happy path', () => {
  describe('Given a path equal to cwd', () => {
    describe('When read runs', () => {
      it('Then it delegates without throwing', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expect(sut.read('/repo')).resolves.toBeInstanceOf(Uint8Array);
        expect(fs.read).toHaveBeenCalledWith('/repo');
      });
    });
  });

  describe('Given a path strictly under cwd', () => {
    describe('When read runs', () => {
      it('Then it delegates with the same path', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        await sut.read('/repo/foo/bar');

        // Assert
        expect(fs.read).toHaveBeenCalledWith('/repo/foo/bar');
      });
    });
  });

  describe('Given cwd that ends in a slash', () => {
    describe('When read runs with a sub-path', () => {
      it('Then it delegates', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo/');

        // Act
        await sut.read('/repo/x');

        // Assert
        expect(fs.read).toHaveBeenCalled();
      });
    });
  });
});

describe('wrapFsValidator — Windows path separators', () => {
  describe('Given a Windows-style cwd', () => {
    describe('When child path uses backslashes', () => {
      it('Then it is accepted', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, 'C:\\Users\\runner\\repo');

        // Act + Assert
        await expect(sut.read('C:\\Users\\runner\\repo\\.git\\HEAD')).resolves.toBeInstanceOf(
          Uint8Array,
        );
      });
    });
    describe('When child path mixes backslash and forward-slash', () => {
      it('Then it is accepted', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, 'C:\\Users\\runner\\repo');

        // Act + Assert
        await expect(sut.read('C:\\Users\\runner\\repo/.git/HEAD')).resolves.toBeInstanceOf(
          Uint8Array,
        );
      });
    });
    describe('When a sibling Windows path is read', () => {
      it('Then it is rejected', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, 'C:\\Users\\runner\\repo');

        // Act + Assert
        await expectOutside(() => sut.read('C:\\Users\\runner\\repo-evil\\steal'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });
});

describe('wrapFsValidator — outside cwd rejected', () => {
  describe('Given a sibling path', () => {
    describe('When read runs', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.read('/etc/passwd'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a path that is a string-prefix of cwd but not actually under it', () => {
    describe('When read runs', () => {
      it('Then throws (e.g. /repo-evil)', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.read('/repo-evil/foo'));
      });
    });
  });

  describe('Given write to a path outside cwd', () => {
    describe('When called', () => {
      it('Then throws and the underlying fs is NOT touched', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.write('/elsewhere', new Uint8Array(0)));
        expect(fs.write).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given rename whose source is outside cwd', () => {
    describe('When called', () => {
      it('Then throws', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.rename('/etc/x', '/repo/y'));
      });
    });
  });

  describe('Given rename whose destination is outside cwd', () => {
    describe('When called', () => {
      it('Then throws', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.rename('/repo/x', '/etc/y'));
      });
    });
  });

  describe('Given symlink whose linkPath is outside cwd', () => {
    describe('When called', () => {
      it('Then throws', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.symlink('arbitrary-target', '/etc/link'));
      });
    });
  });

  describe('Given symlink whose target escapes cwd but whose linkPath is inside', () => {
    describe('When called', () => {
      it('Then delegates with the target untouched', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        await sut.symlink('../outside/lib', '/repo/link');

        // Assert
        expect(fs.symlink).toHaveBeenCalledWith('../outside/lib', '/repo/link');
      });
    });
  });
});

describe('wrapFsValidator — dot-dot segment rejected under an allowed root', () => {
  describe('Given a path that starts with an allowed root prefix but contains a `..` segment', () => {
    describe('When read runs', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO even though the naive prefix check would pass', async () => {
        // Arrange — '/repo/../etc/passwd' satisfies startsWith('/repo/') yet
        // resolves outside '/repo' once the '..' is applied.
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.read('/repo/../etc/passwd'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a path containing a `.. ` (dot-dot-space) segment', () => {
    describe('When read runs', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO (Win32 canonicalisation strips the trailing space, resolving it as `..`)', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.read('/repo/.. /etc/passwd'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });
});

describe('wrapFsValidator — `..` substring that is not a dot-dot segment', () => {
  describe('Given a segment containing `..` in the middle of a longer name', () => {
    describe('When read runs', () => {
      it('Then it delegates without throwing (e.g. /repo/a..b/f)', async () => {
        // Arrange — 'a..b' contains the '..' substring (so the cheap
        // includes('..') prefilter fires) but is not itself a dot-dot
        // segment: it neither equals '..' nor starts with it.
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expect(sut.read('/repo/a..b/f')).resolves.toBeInstanceOf(Uint8Array);
      });
    });
  });

  describe('Given a segment that starts with `..` but is followed by a non-dot/space character', () => {
    describe('When read runs', () => {
      it('Then it delegates without throwing (e.g. /repo/..x/f)', async () => {
        // Arrange — Win32 canonicalisation only strips trailing dots/spaces;
        // '..x' has a real trailing character, so it stays a normal segment.
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expect(sut.read('/repo/..x/f')).resolves.toBeInstanceOf(Uint8Array);
      });
    });
  });

  describe('Given a segment that ends with `..` but does not start with it', () => {
    describe('When read runs', () => {
      it('Then it delegates without throwing (e.g. /repo/x../f)', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expect(sut.read('/repo/x../f')).resolves.toBeInstanceOf(Uint8Array);
      });
    });
  });
});

describe('wrapFsValidator — external-path allowlist sanitisation', () => {
  describe('Given an allowlist containing an empty string', () => {
    describe('When the empty path is accessed', () => {
      it('Then the entry is dropped and the empty path is rejected', async () => {
        // Arrange — a buggy adapter returning '' must not admit the root-relative path.
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', ['']);

        // Act + Assert
        await expectOutside(() => sut.read(''));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given no allowlist argument', () => {
    describe('When an external path is accessed', () => {
      it('Then the default allowlist is empty and admits nothing', async () => {
        // Arrange — the third parameter defaults to an empty allowlist.
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.read('Stryker was here'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });
});

describe('wrapFsValidator — coverage of every wrapped method', () => {
  describe('Given an in-cwd path', () => {
    describe('When %s is called', () => {
      it.each([
        ['readSlice', (s: FileSystem) => s.readSlice('/repo/x', 0, 1)],
        ['readUtf8', (s: FileSystem) => s.readUtf8('/repo/x')],
        ['writeExclusive', (s: FileSystem) => s.writeExclusive('/repo/x', new Uint8Array(0))],
        ['writeUtf8', (s: FileSystem) => s.writeUtf8('/repo/x', '')],
        ['append', (s: FileSystem) => s.append('/repo/x', encode(''))],
        ['exists', (s: FileSystem) => s.exists('/repo/x')],
        ['stat', (s: FileSystem) => s.stat('/repo/x')],
        ['lstat', (s: FileSystem) => s.lstat('/repo/x')],
        ['readdir', (s: FileSystem) => s.readdir('/repo/x')],
        ['mkdir', (s: FileSystem) => s.mkdir('/repo/x')],
        ['rm', (s: FileSystem) => s.rm('/repo/x')],
        ['readlink', (s: FileSystem) => s.readlink('/repo/x')],
        ['chmod', (s: FileSystem) => s.chmod('/repo/x', 0o644)],
        ['rmRecursive', (s: FileSystem) => s.rmRecursive('/repo/x')],
        ['openWithNoFollow', (s: FileSystem) => s.openWithNoFollow('/repo/x', 'read')],
      ])('Then it delegates without throwing', async (_label, call) => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expect(call(sut)).resolves.not.toThrow();
      });
    });
  });

  describe('Given an out-of-cwd path', () => {
    describe('When %s is called', () => {
      it.each([
        ['readSlice', (s: FileSystem) => s.readSlice('/etc/x', 0, 1)],
        ['readUtf8', (s: FileSystem) => s.readUtf8('/etc/x')],
        ['writeExclusive', (s: FileSystem) => s.writeExclusive('/etc/x', new Uint8Array(0))],
        ['writeUtf8', (s: FileSystem) => s.writeUtf8('/etc/x', '')],
        ['append', (s: FileSystem) => s.append('/etc/x', encode(''))],
        ['exists', (s: FileSystem) => s.exists('/etc/x')],
        ['stat', (s: FileSystem) => s.stat('/etc/x')],
        ['lstat', (s: FileSystem) => s.lstat('/etc/x')],
        ['readdir', (s: FileSystem) => s.readdir('/etc/x')],
        ['mkdir', (s: FileSystem) => s.mkdir('/etc/x')],
        ['rm', (s: FileSystem) => s.rm('/etc/x')],
        ['readlink', (s: FileSystem) => s.readlink('/etc/x')],
        ['chmod', (s: FileSystem) => s.chmod('/etc/x', 0o644)],
        ['rmRecursive', (s: FileSystem) => s.rmRecursive('/etc/x')],
        ['openWithNoFollow', (s: FileSystem) => s.openWithNoFollow('/etc/x', 'read')],
      ])('Then throws PATHSPEC_OUTSIDE_REPO', async (_label, call) => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => call(sut) as Promise<unknown>);
      });
    });
  });

  describe('Given a root list containing an empty string beside a real root', () => {
    describe('When a path outside the real root is read', () => {
      it('Then the empty root is discarded and the read throws PATHSPEC_OUTSIDE_REPO', async () => {
        // Arrange — an unfiltered '' root would contain every path.
        const fs = stubFs();
        const sut = wrapFsValidator(fs, ['', '/repo']);

        // Act + Assert
        await expectOutside(() => sut.readUtf8('/etc/shadow'));
      });
    });

    describe('When a path inside the real root is read', () => {
      it('Then the read is admitted', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, ['', '/repo']);

        // Act
        await sut.readUtf8('/repo/file');

        // Assert
        expect(fs.readUtf8).toHaveBeenCalledWith('/repo/file');
      });
    });
  });

  describe('Given a root list whose only entry is an empty string', () => {
    describe('When wrapFsValidator is constructed', () => {
      it('Then it fails closed with PATHSPEC_OUTSIDE_REPO instead of guarding nothing', () => {
        // Arrange
        const fs = stubFs();

        // Act
        let caught: unknown;
        try {
          wrapFsValidator(fs, ['']);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: '' });
      });
    });
  });

  describe('Given a root list whose only entry carries a dot-dot segment', () => {
    describe('When wrapFsValidator is constructed', () => {
      it('Then it fails closed with PATHSPEC_OUTSIDE_REPO naming that root', () => {
        // Arrange
        const fs = stubFs();

        // Act
        let caught: unknown;
        try {
          wrapFsValidator(fs, ['/repo/../etc']);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'PATHSPEC_OUTSIDE_REPO',
          path: '/repo/../etc',
        });
      });
    });
  });

  describe('Given a single-string root that sanitises away', () => {
    describe('When wrapFsValidator is constructed', () => {
      it('Then it fails closed naming that root (the string form of the throw)', () => {
        // Arrange
        const fs = stubFs();

        // Act
        let caught: unknown;
        try {
          wrapFsValidator(fs, '/repo/../etc');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'PATHSPEC_OUTSIDE_REPO',
          path: '/repo/../etc',
        });
      });
    });
  });

  describe('Given an empty root array', () => {
    describe('When wrapFsValidator is constructed', () => {
      it('Then it fails closed with an empty path (the ?? fallback)', () => {
        // Arrange
        const fs = stubFs();

        // Act
        let caught: unknown;
        try {
          wrapFsValidator(fs, []);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: '' });
      });
    });
  });
});

describe('wrapFsValidator — guardReads: false (branded first-party adapters)', () => {
  describe('Given guardReads: false and a read path outside every root', () => {
    describe('When read runs', () => {
      it('Then it delegates without throwing — the wrapper no longer guards reads', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expect(sut.read('/etc/passwd')).resolves.toBeInstanceOf(Uint8Array);
        expect(fs.read).toHaveBeenCalledWith('/etc/passwd');
      });
    });
  });

  describe('Given guardReads: false and every other read surface with a path outside every root', () => {
    describe('When each is called', () => {
      it.each([
        ['readSlice', (s: FileSystem) => s.readSlice('/etc/x', 0, 1)],
        ['readUtf8', (s: FileSystem) => s.readUtf8('/etc/x')],
        ['exists', (s: FileSystem) => s.exists('/etc/x')],
        ['stat', (s: FileSystem) => s.stat('/etc/x')],
        ['lstat', (s: FileSystem) => s.lstat('/etc/x')],
        ['readdir', (s: FileSystem) => s.readdir('/etc/x')],
        ['readlink', (s: FileSystem) => s.readlink('/etc/x')],
        ['openWithNoFollow(read)', (s: FileSystem) => s.openWithNoFollow('/etc/x', 'read')],
      ])('Then %s delegates without throwing', async (_label, call) => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expect(call(sut)).resolves.not.toThrow();
      });
    });
  });

  describe('Given guardReads: false and a write path outside every root', () => {
    describe('When write runs', () => {
      it('Then it STILL throws PATHSPEC_OUTSIDE_REPO — guardReads never weakens write guarding', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(() => sut.write('/etc/passwd', new Uint8Array(0)));
        expect(fs.write).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given guardReads: false and every other write surface with a path outside every root', () => {
    describe('When each is called', () => {
      it.each([
        [
          'writeSlice/writeStream',
          (s: FileSystem) => s.writeStream('/etc/x', (async function* () {})()),
        ],
        ['writeExclusive', (s: FileSystem) => s.writeExclusive('/etc/x', new Uint8Array(0))],
        ['writeUtf8', (s: FileSystem) => s.writeUtf8('/etc/x', '')],
        ['append', (s: FileSystem) => s.append('/etc/x', encode(''))],
        ['mkdir', (s: FileSystem) => s.mkdir('/etc/x')],
        ['rm', (s: FileSystem) => s.rm('/etc/x')],
        ['chmod', (s: FileSystem) => s.chmod('/etc/x', 0o644)],
        ['rmRecursive', (s: FileSystem) => s.rmRecursive('/etc/x')],
        ['openWithNoFollow(write)', (s: FileSystem) => s.openWithNoFollow('/etc/x', 'write')],
      ])('Then %s still throws PATHSPEC_OUTSIDE_REPO', async (_label, call) => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(() => call(sut) as Promise<unknown>);
      });
    });
  });

  describe('Given guardReads: false and rename whose source or destination is outside every root', () => {
    describe('When called', () => {
      it('Then it still throws — rename is a write surface, unaffected by guardReads', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(() => sut.rename('/etc/x', '/repo/y'));
      });
    });
  });

  describe('Given guardReads: false and symlink whose linkPath is outside every root', () => {
    describe('When called', () => {
      it('Then it still throws — symlink is a write surface, unaffected by guardReads', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(() => sut.symlink('arbitrary-target', '/etc/link'));
      });
    });
  });

  describe('Given no options argument at all', () => {
    describe('When a read path outside every root is read', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO — guardReads defaults to true', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(() => sut.read('/etc/passwd'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given guardReads: true supplied explicitly', () => {
    describe('When a read path outside every root is read', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO — identical to the default', async () => {
        // Arrange
        const fs = stubFs();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: true });

        // Act + Assert
        await expectOutside(() => sut.read('/etc/passwd'));
        expect(fs.read).not.toHaveBeenCalled();
      });
    });
  });
});

describe('wrapFsValidator — the optional lexists probe', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithLexists = (): FileSystem & { readonly probed: string[] } => {
    const probed: string[] = [];
    return {
      ...stubFs(),
      probed,
      lexists(this: { readonly probed: string[] }, path: string): Promise<boolean> {
        this.probed.push(path);
        return Promise.resolve(true);
      },
    };
  };

  describe('Given an adapter providing lexists and an in-cwd path', () => {
    describe('When lexists is called through the wrapper', () => {
      it('Then it delegates on the adapter and returns its answer', async () => {
        // Arrange
        const fs = fsWithLexists();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        const result = await sut.lexists?.('/repo/x');

        // Assert
        expect(result).toBe(true);
        expect(fs.probed).toEqual(['/repo/x']);
      });
    });
  });

  describe('Given an adapter providing lexists and a path outside every root', () => {
    describe('When lexists is called through the wrapper', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without probing', async () => {
        // Arrange
        const fs = fsWithLexists();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(async () => sut.lexists?.('/etc/x'));
        expect(fs.probed).toEqual([]);
      });
    });
  });

  describe('Given guardReads: false, an adapter providing lexists and a path outside every root', () => {
    describe('When lexists is called through the wrapper', () => {
      it('Then it delegates as every other read surface does', async () => {
        // Arrange
        const fs = fsWithLexists();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act
        const result = await sut.lexists?.('/etc/x');

        // Assert
        expect(result).toBe(true);
        expect(fs.probed).toEqual(['/etc/x']);
      });
    });
  });

  describe('Given an adapter without lexists', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no lexists either', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('lexists' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional atomicRename capability', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithAtomicRename = (): FileSystem & { readonly renamed: string[][] } => {
    const renamed: string[][] = [];
    return {
      ...stubFs(),
      renamed,
      atomicRename(this: { readonly renamed: string[][] }, src: string, dst: string) {
        this.renamed.push([src, dst]);
        return Promise.resolve();
      },
    };
  };

  describe('Given an adapter providing atomicRename and two in-root paths', () => {
    describe('When atomicRename is called through the wrapper', () => {
      it('Then it delegates on the adapter with both paths', async () => {
        // Arrange
        const fs = fsWithAtomicRename();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        await sut.atomicRename?.('/repo/a.lock', '/repo/a');

        // Assert
        expect(fs.renamed).toEqual([['/repo/a.lock', '/repo/a']]);
      });
    });
  });

  describe.each([
    { side: 'source', src: '/etc/a.lock', dst: '/repo/a' },
    { side: 'destination', src: '/repo/a.lock', dst: '/etc/a' },
  ])('Given an adapter providing atomicRename and a $side outside every root', ({ src, dst }) => {
    describe('When atomicRename is called through a wrapper that does not guard reads', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without renaming, as rename does', async () => {
        // Arrange
        const fs = fsWithAtomicRename();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(async () => sut.atomicRename?.(src, dst));
        expect(fs.renamed).toEqual([]);
      });
    });
  });

  describe('Given an adapter without atomicRename, as the browser adapter is', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no atomicRename either, so callers keep their degraded path', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('atomicRename' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional renameDirectory capability', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithRenameDirectory = (): FileSystem & { readonly renamed: string[][] } => {
    const renamed: string[][] = [];
    return {
      ...stubFs(),
      renamed,
      renameDirectory(this: { readonly renamed: string[][] }, src: string, dst: string) {
        this.renamed.push([src, dst]);
        return Promise.resolve();
      },
    };
  };

  describe('Given an adapter providing renameDirectory and two in-root paths', () => {
    describe('When renameDirectory is called through the wrapper', () => {
      it('Then it delegates on the adapter with both paths', async () => {
        // Arrange
        const fs = fsWithRenameDirectory();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        await sut.renameDirectory?.('/repo/d', '/repo/e');

        // Assert
        expect(fs.renamed).toEqual([['/repo/d', '/repo/e']]);
      });
    });
  });

  describe.each([
    { side: 'source', src: '/etc/d', dst: '/repo/e' },
    { side: 'destination', src: '/repo/d', dst: '/etc/e' },
  ])(
    'Given an adapter providing renameDirectory and a $side outside every root',
    ({ src, dst }) => {
      describe('When renameDirectory is called through a wrapper that does not guard reads', () => {
        it('Then it throws PATHSPEC_OUTSIDE_REPO without renaming, as rename does', async () => {
          // Arrange
          const fs = fsWithRenameDirectory();
          const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

          // Act + Assert
          await expectOutside(async () => sut.renameDirectory?.(src, dst));
          expect(fs.renamed).toEqual([]);
        });
      });
    },
  );

  describe('Given an adapter without renameDirectory, as the browser adapter is', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no renameDirectory either, so callers keep their degraded path', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('renameDirectory' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional utimeNow capability', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithUtimeNow = (): FileSystem & { readonly touched: string[] } => {
    const touched: string[] = [];
    return {
      ...stubFs(),
      touched,
      utimeNow(this: { readonly touched: string[] }, path: string) {
        this.touched.push(path);
        return Promise.resolve();
      },
    };
  };

  describe('Given an fs with utimeNow and an in-root path', () => {
    describe('When wrapped and utimeNow is called', () => {
      it('Then utimeNow is forwarded on the adapter with the path', async () => {
        // Arrange
        const fs = fsWithUtimeNow();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        await sut.utimeNow?.('/repo/a');

        // Assert
        expect(fs.touched).toEqual(['/repo/a']);
      });
    });
  });

  describe('Given an fs with utimeNow and a path outside every root', () => {
    describe('When utimeNow is called through a wrapper that does not guard reads', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO before delegating', async () => {
        // Arrange
        const fs = fsWithUtimeNow();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(async () => sut.utimeNow?.('/etc/a'));
        expect(fs.touched).toEqual([]);
      });
    });
  });

  describe('Given an fs without utimeNow', () => {
    describe('When wrapped', () => {
      it("Then 'utimeNow' in sut is false", () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('utimeNow' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional rmdir capability', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithRmdir = (): FileSystem & { readonly removed: string[] } => {
    const removed: string[] = [];
    return {
      ...stubFs(),
      removed,
      rmdir(this: { readonly removed: string[] }, path: string) {
        this.removed.push(path);
        return Promise.resolve();
      },
    };
  };

  describe('Given an fs with rmdir and an in-root path', () => {
    describe('When wrapped and rmdir is called', () => {
      it('Then rmdir is forwarded on the adapter with the path', async () => {
        // Arrange
        const fs = fsWithRmdir();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        await sut.rmdir?.('/repo/a');

        // Assert
        expect(fs.removed).toEqual(['/repo/a']);
      });
    });
  });

  describe('Given an fs with rmdir and a path outside every root', () => {
    describe('When rmdir is called through a wrapper that does not guard reads', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO before delegating', async () => {
        // Arrange
        const fs = fsWithRmdir();
        const sut = wrapFsValidator(fs, '/repo', [], { guardReads: false });

        // Act + Assert
        await expectOutside(async () => sut.rmdir?.('/etc/a'));
        expect(fs.removed).toEqual([]);
      });
    });
  });

  describe('Given an fs without rmdir', () => {
    describe('When wrapped', () => {
      it("Then 'rmdir' in sut is false", () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('rmdir' in sut).toBe(false);
      });
    });
  });
});

const fakeFileStat = { isFile: true } as unknown as FileStat;

describe('wrapFsValidator — the optional tryLstat probe', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithTryLstat = (): FileSystem & { readonly probed: string[] } => {
    const probed: string[] = [];
    return {
      ...stubFs(),
      probed,
      tryLstat(this: { readonly probed: string[] }, path: string): Promise<FileStat> {
        this.probed.push(path);
        return Promise.resolve(fakeFileStat);
      },
    };
  };

  describe('Given an adapter providing tryLstat and an in-cwd path', () => {
    describe('When tryLstat is called through the wrapper', () => {
      it('Then it delegates on the adapter and returns its answer', async () => {
        // Arrange
        const fs = fsWithTryLstat();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        const result = await sut.tryLstat?.('/repo/x');

        // Assert
        expect(result).toEqual(fakeFileStat);
        expect(fs.probed).toEqual(['/repo/x']);
      });
    });
  });

  describe('Given an adapter providing tryLstat and a path outside every root', () => {
    describe('When tryLstat is called through the wrapper', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without probing', async () => {
        // Arrange
        const fs = fsWithTryLstat();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(async () => sut.tryLstat?.('/etc/x'));
        expect(fs.probed).toEqual([]);
      });
    });
  });

  describe('Given an adapter without tryLstat', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no tryLstat either', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('tryLstat' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional readdirInOsOrder listing', () => {
  const listing = [{ name: 'a', isFile: true, isDirectory: false, isSymbolicLink: false }];
  // A method that reads its own receiver, as a class-based adapter's does.
  const fsWithListing = (): FileSystem & { readonly probed: string[] } => {
    const probed: string[] = [];
    return {
      ...stubFs(),
      probed,
      readdirInOsOrder(this: { readonly probed: string[] }, path: string) {
        this.probed.push(path);
        return Promise.resolve(listing);
      },
    };
  };

  describe('Given an adapter providing readdirInOsOrder and an in-cwd path', () => {
    describe('When readdirInOsOrder is called through the wrapper', () => {
      it('Then it delegates on the adapter and returns its answer', async () => {
        // Arrange
        const fs = fsWithListing();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        const result = await sut.readdirInOsOrder?.('/repo/x');

        // Assert
        expect(result).toEqual(listing);
        expect(fs.probed).toEqual(['/repo/x']);
      });
    });
  });

  describe('Given an adapter providing readdirInOsOrder and a path outside every root', () => {
    describe('When readdirInOsOrder is called through the wrapper', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without listing', async () => {
        // Arrange
        const fs = fsWithListing();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(async () => sut.readdirInOsOrder?.('/etc/x'));
        expect(fs.probed).toEqual([]);
      });
    });
  });

  describe('Given an adapter without readdirInOsOrder', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no readdirInOsOrder either', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('readdirInOsOrder' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional lstatIfReachable probe', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithProbe = (): FileSystem & { readonly probed: string[] } => {
    const probed: string[] = [];
    return {
      ...stubFs(),
      probed,
      lstatIfReachable(this: { readonly probed: string[] }, path: string): Promise<FileStat> {
        this.probed.push(path);
        return Promise.resolve(fakeFileStat);
      },
    };
  };

  describe('Given an adapter providing lstatIfReachable and an in-cwd path', () => {
    describe('When lstatIfReachable is called through the wrapper', () => {
      it('Then it delegates on the adapter and returns its answer', async () => {
        // Arrange
        const fs = fsWithProbe();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        const result = await sut.lstatIfReachable?.('/repo/x');

        // Assert
        expect(result).toEqual(fakeFileStat);
        expect(fs.probed).toEqual(['/repo/x']);
      });
    });
  });

  describe('Given an adapter providing lstatIfReachable and a path outside every root', () => {
    describe('When lstatIfReachable is called through the wrapper', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without probing', async () => {
        // Arrange
        const fs = fsWithProbe();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(async () => sut.lstatIfReachable?.('/etc/x'));
        expect(fs.probed).toEqual([]);
      });
    });
  });

  describe('Given an adapter without lstatIfReachable', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no lstatIfReachable either', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('lstatIfReachable' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional lstatReachableSync probe', () => {
  const fsWithSyncProbe = (): FileSystem & { readonly probed: string[] } => {
    const probed: string[] = [];
    return {
      ...stubFs(),
      probed,
      lstatReachableSync(this: { readonly probed: string[] }, path: string): boolean {
        this.probed.push(path);
        return true;
      },
    };
  };

  describe('Given an adapter providing lstatReachableSync and an in-cwd path', () => {
    describe('When it is called through the wrapper', () => {
      it('Then it delegates on the adapter and returns its answer', () => {
        // Arrange
        const fs = fsWithSyncProbe();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        const result = sut.lstatReachableSync?.('/repo/x');

        // Assert
        expect(result).toBe(true);
        expect(fs.probed).toEqual(['/repo/x']);
      });
    });
  });

  describe('Given an adapter providing lstatReachableSync and a path outside every root', () => {
    describe('When it is called through the wrapper', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without probing', () => {
        // Arrange
        const fs = fsWithSyncProbe();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        let caught: unknown;
        try {
          sut.lstatReachableSync?.('/etc/x');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { code?: string } }).data?.code).toBe('PATHSPEC_OUTSIDE_REPO');
        expect(fs.probed).toEqual([]);
      });
    });
  });

  describe('Given an adapter without lstatReachableSync', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes none either', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('lstatReachableSync' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional tryReadUtf8 probe', () => {
  // A method that reads its own receiver, as a class-based adapter's does: the wrapper must
  // call it on the adapter, not detached from it.
  const fsWithTryReadUtf8 = (): FileSystem & { readonly probed: string[] } => {
    const probed: string[] = [];
    return {
      ...stubFs(),
      probed,
      tryReadUtf8(this: { readonly probed: string[] }, path: string): Promise<string> {
        this.probed.push(path);
        return Promise.resolve('content');
      },
    };
  };

  describe('Given an adapter providing tryReadUtf8 and an in-cwd path', () => {
    describe('When tryReadUtf8 is called through the wrapper', () => {
      it('Then it delegates on the adapter and returns its answer', async () => {
        // Arrange
        const fs = fsWithTryReadUtf8();
        const sut = wrapFsValidator(fs, '/repo');

        // Act
        const result = await sut.tryReadUtf8?.('/repo/x');

        // Assert
        expect(result).toBe('content');
        expect(fs.probed).toEqual(['/repo/x']);
      });
    });
  });

  describe('Given an adapter providing tryReadUtf8 and a path outside every root', () => {
    describe('When tryReadUtf8 is called through the wrapper', () => {
      it('Then it throws PATHSPEC_OUTSIDE_REPO without probing', async () => {
        // Arrange
        const fs = fsWithTryReadUtf8();
        const sut = wrapFsValidator(fs, '/repo');

        // Act + Assert
        await expectOutside(async () => sut.tryReadUtf8?.('/etc/x'));
        expect(fs.probed).toEqual([]);
      });
    });
  });

  describe('Given an adapter without tryReadUtf8', () => {
    describe('When the wrapper is built', () => {
      it('Then the wrapper exposes no tryReadUtf8 either', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('tryReadUtf8' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — the optional holdsRawBytes flag', () => {
  describe.each([{ holdsRawBytes: true }, { holdsRawBytes: false }])(
    'Given an inner adapter whose holdsRawBytes is $holdsRawBytes',
    ({ holdsRawBytes }) => {
      describe('When it is wrapped', () => {
        it('Then the wrapper answers the same value', () => {
          // Arrange
          const fs: FileSystem = { ...stubFs(), holdsRawBytes };

          // Act
          const sut = wrapFsValidator(fs, '/repo');

          // Assert
          expect(sut.holdsRawBytes).toBe(holdsRawBytes);
        });
      });
    },
  );

  describe('Given an inner adapter without holdsRawBytes', () => {
    describe('When it is wrapped', () => {
      it('Then the wrapper has no such key', () => {
        // Arrange
        const fs = stubFs();

        // Act
        const sut = wrapFsValidator(fs, '/repo');

        // Assert
        expect('holdsRawBytes' in sut).toBe(false);
      });
    });
  });
});

describe('wrapFsValidator — write creation options', () => {
  const innerStat = { size: 7 } as unknown as FileStat;

  describe('Given an in-root path and a creation mode', () => {
    describe('When write is called', () => {
      it('Then the inner write receives the options and its stat is resolved', async () => {
        // Arrange
        const inner = stubFs();
        const write = vi.fn(async () => innerStat);
        const sut = wrapFsValidator({ ...inner, write }, ['/repo']);
        const data = new Uint8Array([1]);

        // Act
        const result = await sut.write('/repo/a', data, { mode: 0o777 });

        // Assert
        expect(write).toHaveBeenCalledExactlyOnceWith('/repo/a', data, { mode: 0o777 });
        expect(result).toBe(innerStat);
      });
    });

    describe('When writeStream is called', () => {
      it('Then the inner writeStream receives the options and its stat is resolved', async () => {
        // Arrange
        const inner = stubFs();
        const writeStream = vi.fn(async () => innerStat);
        const sut = wrapFsValidator({ ...inner, writeStream }, ['/repo']);
        const source = (async function* () {})();

        // Act
        const result = await sut.writeStream('/repo/a', source, { mode: 0o666 });

        // Assert
        expect(writeStream).toHaveBeenCalledExactlyOnceWith('/repo/a', source, { mode: 0o666 });
        expect(result).toBe(innerStat);
      });
    });
  });
});
