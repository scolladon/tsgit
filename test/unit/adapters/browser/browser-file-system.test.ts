/// <reference lib="dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFileSystem } from '../../../../src/adapters/browser/browser-file-system.js';
import { errorDataCode } from '../../../../src/domain/error-data-code.js';
import { TsgitError } from '../../../../src/domain/index.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import { CHUNK_WRITERS, chunkRecorder } from './chunk-recorder-double.js';
import { sharedStore } from './store-double.js';
import { lockManager } from './web-locks-double.js';

beforeEach(() => {
  vi.stubGlobal('navigator', { locks: lockManager().locks });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BrowserFileSystem', () => {
  describe('Given a browser file system', () => {
    describe('When checking for the utimeNow capability', () => {
      it('Then the adapter does not expose utimeNow (structurally absent, not merely undefined)', () => {
        // Arrange
        const sut = new BrowserFileSystem({} as unknown as FileSystemDirectoryHandle);

        // Act
        const result = 'utimeNow' in sut;

        // Assert
        expect(result).toBe(false);
      });
    });

    describe('When checking for the atomicRename capability', () => {
      it('Then the adapter exposes atomicRename', () => {
        // Arrange
        const sut = new BrowserFileSystem({} as unknown as FileSystemDirectoryHandle);

        // Act
        const result = 'atomicRename' in sut;

        // Assert
        expect(result).toBe(true);
      });
    });

    describe('When checking for the renameDirectory capability', () => {
      it('Then the adapter does not expose renameDirectory (structurally absent, not merely undefined)', () => {
        // Arrange
        const sut = new BrowserFileSystem({} as unknown as FileSystemDirectoryHandle);

        // Act
        const result = 'renameDirectory' in sut;

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});

describe('BrowserFileSystem rejection classification', () => {
  // A root handle whose file lookup rejects with the given value; a root-level leaf never
  // walks a parent, so this is the only OPFS call the write reaches.
  const rootRejectingWith = (rejection: unknown): FileSystemDirectoryHandle =>
    ({
      getFileHandle: async () => {
        throw rejection;
      },
    }) as unknown as FileSystemDirectoryHandle;

  describe('Given a root handle whose file lookup rejects with a plain object named TypeMismatchError', () => {
    describe('When writing a root-level file', () => {
      it('Then throws PERMISSION_DENIED — the name is read structurally, not through instanceof', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootRejectingWith({ name: 'TypeMismatchError' }));

        // Act
        let caught: unknown;
        try {
          await sut.write('occupied', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('PERMISSION_DENIED');
        if (data.code === 'PERMISSION_DENIED') expect(data.path).toBe('occupied');
      });
    });
  });

  describe('Given a root handle whose file lookup rejects with a bare string', () => {
    describe('When writing a root-level file', () => {
      it('Then throws FILE_NOT_FOUND — a rejection without a name is not a directory occupant', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootRejectingWith('TypeMismatchError'));

        // Act
        let caught: unknown;
        try {
          await sut.write('occupied', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
      });
    });
  });

  describe('Given a root handle whose file lookup rejects with null', () => {
    describe('When writing a root-level file', () => {
      it('Then throws FILE_NOT_FOUND — a null rejection carries no name to classify', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootRejectingWith(null));

        // Act
        let caught: unknown;
        try {
          await sut.write('occupied', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
      });
    });
  });

  describe('Given a root handle whose file lookup rejects with an object whose name is not a string', () => {
    describe('When writing a root-level file', () => {
      it('Then throws FILE_NOT_FOUND', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootRejectingWith({ name: 42 }));

        // Act
        let caught: unknown;
        try {
          await sut.write('occupied', new Uint8Array([1]));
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

describe('BrowserFileSystem readdir rejection classification', () => {
  // A root handle whose directory lookup rejects with the given value; a root-level path never
  // walks a parent, so this is the only OPFS call the listing reaches.
  const rootWhoseDirectoryLookupRejectsWith = (rejection: unknown): FileSystemDirectoryHandle =>
    ({
      getDirectoryHandle: async () => {
        throw rejection;
      },
    }) as unknown as FileSystemDirectoryHandle;

  describe('Given a root handle whose directory lookup rejects with TypeMismatchError, as OPFS does for a file entry', () => {
    describe('When listing that root-level entry', () => {
      it('Then throws NOT_A_DIRECTORY carrying the requested path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(
          rootWhoseDirectoryLookupRejectsWith({ name: 'TypeMismatchError' }),
        );

        // Act
        let caught: unknown;
        try {
          await sut.readdir('regular-file');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('NOT_A_DIRECTORY');
        if (data.code === 'NOT_A_DIRECTORY') expect(data.path).toBe('regular-file');
      });
    });
  });

  describe('Given a root handle whose directory lookup rejects with NotFoundError', () => {
    describe('When listing that root-level entry', () => {
      it('Then throws FILE_NOT_FOUND carrying the requested path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(
          rootWhoseDirectoryLookupRejectsWith({ name: 'NotFoundError' }),
        );

        // Act
        let caught: unknown;
        try {
          await sut.readdir('missing-entry');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('FILE_NOT_FOUND');
        if (data.code === 'FILE_NOT_FOUND') expect(data.path).toBe('missing-entry');
      });
    });
  });
});

const rejectionNamed = (name: string): { readonly name: string } => ({ name });

// A file handle holding one byte, enough for a read to succeed.
const fileHandle = {
  getFile: async () => new Blob([new Uint8Array([1])]),
  move: async () => undefined,
};

// A directory handle whose child lookups answer from `children`, as OPFS does whatever `create`
// asks: a `'file'` child resolves a file lookup and rejects a directory lookup with
// TypeMismatchError, a directory child the reverse, and a missing child rejects both with
// NotFoundError.
const directory = (
  children: Readonly<Record<string, 'file' | FileSystemDirectoryHandle>>,
): FileSystemDirectoryHandle => {
  const lookup = (name: string, kind: 'file' | 'directory'): Promise<unknown> => {
    const child = children[name];
    if (child === undefined) return Promise.reject(rejectionNamed('NotFoundError'));
    const isFile = child === 'file';
    if (isFile !== (kind === 'file')) return Promise.reject(rejectionNamed('TypeMismatchError'));
    return Promise.resolve(isFile ? fileHandle : child);
  };
  return {
    getFileHandle: vi.fn((name: string) => lookup(name, 'file')),
    getDirectoryHandle: vi.fn((name: string) => lookup(name, 'directory')),
  } as unknown as FileSystemDirectoryHandle;
};

describe('BrowserFileSystem beneath a regular file', () => {
  const beneath = 'file.txt/x';

  describe.each([
    { name: 'read', invoke: (sut: BrowserFileSystem) => sut.read(beneath) },
    { name: 'readSlice', invoke: (sut: BrowserFileSystem) => sut.readSlice(beneath, 0, 1) },
    { name: 'readUtf8', invoke: (sut: BrowserFileSystem) => sut.readUtf8(beneath) },
    { name: 'write', invoke: (sut: BrowserFileSystem) => sut.write(beneath, new Uint8Array([1])) },
    {
      name: 'writeStream',
      invoke: (sut: BrowserFileSystem) =>
        sut.writeStream(
          beneath,
          (async function* () {
            yield new Uint8Array([1]);
          })(),
        ),
    },
    {
      name: 'writeExclusive',
      invoke: (sut: BrowserFileSystem) => sut.writeExclusive(beneath, new Uint8Array([1])),
    },
    { name: 'writeUtf8', invoke: (sut: BrowserFileSystem) => sut.writeUtf8(beneath, 'x') },
    { name: 'append', invoke: (sut: BrowserFileSystem) => sut.append(beneath, encode('x')) },
    { name: 'exists', invoke: (sut: BrowserFileSystem) => sut.exists(beneath) },
    { name: 'stat', invoke: (sut: BrowserFileSystem) => sut.stat(beneath) },
    { name: 'lstat', invoke: (sut: BrowserFileSystem) => sut.lstat(beneath) },
    { name: 'lexists', invoke: (sut: BrowserFileSystem) => sut.lexists(beneath) },
    { name: 'tryLstat', invoke: (sut: BrowserFileSystem) => sut.tryLstat(beneath) },
    { name: 'tryReadUtf8', invoke: (sut: BrowserFileSystem) => sut.tryReadUtf8(beneath) },
    { name: 'readdir', invoke: (sut: BrowserFileSystem) => sut.readdir(beneath) },
    { name: 'mkdir', invoke: (sut: BrowserFileSystem) => sut.mkdir(beneath) },
    { name: 'rm', invoke: (sut: BrowserFileSystem) => sut.rm(beneath) },
    { name: 'rename source', invoke: (sut: BrowserFileSystem) => sut.rename(beneath, 'moved.txt') },
    {
      name: 'rename destination',
      invoke: (sut: BrowserFileSystem) => sut.rename('file.txt', beneath),
    },
    { name: 'chmod', invoke: (sut: BrowserFileSystem) => sut.chmod(beneath, 0o644) },
    { name: 'rmRecursive', invoke: (sut: BrowserFileSystem) => sut.rmRecursive(beneath) },
  ])(
    'Given a regular file standing where a directory is needed, When $name addresses a path beneath it',
    ({ invoke }) => {
      it('Then it throws NOT_A_DIRECTORY carrying the requested path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(directory({ 'file.txt': 'file' }));

        // Act
        let caught: unknown;
        try {
          await invoke(sut);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('NOT_A_DIRECTORY');
        if (data.code === 'NOT_A_DIRECTORY') expect(data.path).toBe(beneath);
      });
    },
  );

  describe('Given a directory lookup that rejects with anything but TypeMismatchError, When read addresses a path beneath it', () => {
    it('Then it still throws FILE_NOT_FOUND', async () => {
      // Arrange
      const sut = new BrowserFileSystem(directory({}));

      // Act
      let caught: unknown;
      try {
        await sut.read('gone/x');
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data.code).toBe('FILE_NOT_FOUND');
    });
  });
});

describe('BrowserFileSystem mkdir', () => {
  describe('Given a regular file holding the path itself, When mkdir creates it', () => {
    it('Then it throws FILE_EXISTS carrying the requested path, as the node adapter does', async () => {
      // Arrange
      const sut = new BrowserFileSystem(directory({ 'file.txt': 'file' }));

      // Act
      let caught: unknown;
      try {
        await sut.mkdir('file.txt');
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('FILE_EXISTS');
      if (data.code === 'FILE_EXISTS') expect(data.path).toBe('file.txt');
    });
  });

  // A root handle whose every directory lookup rejects with the given value.
  const rootWhoseDirectoryCreationRejectsWith = (rejection: unknown): FileSystemDirectoryHandle =>
    ({
      getDirectoryHandle: async () => {
        throw rejection;
      },
    }) as unknown as FileSystemDirectoryHandle;

  describe.each([
    { name: 'NotAllowedError', rejection: rejectionNamed('NotAllowedError') },
    { name: 'InvalidModificationError', rejection: rejectionNamed('InvalidModificationError') },
    { name: 'QuotaExceededError', rejection: rejectionNamed('QuotaExceededError') },
    { name: 'TypeError', rejection: new TypeError('name is not allowed') },
  ])('Given OPFS rejects a directory creation with $name', ({ rejection }) => {
    describe.each([
      { segment: 'the leaf', path: 'entry' },
      { segment: 'a parent', path: 'parent/entry' },
    ])('When mkdir creates $segment', ({ path }) => {
      it('Then it throws FILE_NOT_FOUND carrying the path, as every other walk maps it', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootWhoseDirectoryCreationRejectsWith(rejection));

        // Act
        let caught: unknown;
        try {
          await sut.mkdir(path);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('FILE_NOT_FOUND');
        if (data.code === 'FILE_NOT_FOUND') expect(data.path).toBe(path);
      });
    });
  });
});

describe('BrowserFileSystem rename onto itself', () => {
  describe('Given a file, When renamed onto its own path', () => {
    it('Then it resolves as a no-op without removing the entry', async () => {
      // Arrange
      const root = directory({ 'same.txt': 'file' });
      const sut = new BrowserFileSystem(root);

      // Act
      await sut.rename('same.txt', 'same.txt');
      const result = await sut.exists('same.txt');

      // Assert
      expect(result).toBe(true);
    });
  });
});

describe('BrowserFileSystem lexists', () => {
  describe.each([
    { label: 'a file', path: 'sub/file.txt', expected: true },
    { label: 'a directory', path: 'sub/nested', expected: true },
    { label: 'a missing entry in an existing directory', path: 'sub/missing.txt', expected: false },
    { label: 'an entry beneath a missing directory', path: 'gone/file.txt', expected: false },
    { label: 'the root', path: '/', expected: true },
  ])('Given $label', ({ path, expected }) => {
    describe('When lexists probes it', () => {
      it(`Then it reports ${expected}`, async () => {
        // Arrange
        const root = directory({ sub: directory({ 'file.txt': 'file', nested: directory({}) }) });
        const sut = new BrowserFileSystem(root);

        // Act
        const result = await sut.lexists(path);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a missing entry in an existing directory', () => {
    describe('When lexists probes it', () => {
      it('Then it looks the leaf up once, as a file, and never again as a directory', async () => {
        // Arrange
        const sub = directory({});
        const sut = new BrowserFileSystem(directory({ sub }));

        // Act
        await sut.lexists('sub/missing.txt');

        // Assert
        expect(sub.getFileHandle).toHaveBeenCalledTimes(1);
        expect(sub.getDirectoryHandle).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a path with a parent-directory segment', () => {
    describe('When lexists probes it', () => {
      it('Then it throws PERMISSION_DENIED carrying the path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(directory({}));

        // Act
        let caught: unknown;
        try {
          await sut.lexists('sub/../escape');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('PERMISSION_DENIED');
        if (data.code === 'PERMISSION_DENIED') expect(data.path).toBe('sub/../escape');
      });
    });
  });
});

describe('BrowserFileSystem tryLstat / tryReadUtf8 — non-throwing probes', () => {
  describe('Given a path with no entry', () => {
    describe('When tryLstat is called', () => {
      it("Then it resolves undefined, matching lstat's FILE_NOT_FOUND", async () => {
        // Arrange
        const sut = new BrowserFileSystem(directory({}));

        // Act
        const result = await sut.tryLstat('missing.bin');

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When tryReadUtf8 is called', () => {
      it("Then it resolves undefined, matching readUtf8's FILE_NOT_FOUND", async () => {
        // Arrange
        const sut = new BrowserFileSystem(directory({}));

        // Act
        const result = await sut.tryReadUtf8('missing.txt');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a present regular file', () => {
    const presentFileHandle = (content: string): FileSystemFileHandle =>
      ({
        getFile: async () => new File([content], 'probe', { lastModified: 1_700_000_000_000 }),
      }) as unknown as FileSystemFileHandle;

    describe('When tryLstat is called', () => {
      it('Then it equals lstat', async () => {
        // Arrange
        const root = {
          getFileHandle: async () => presentFileHandle('x'),
        } as unknown as FileSystemDirectoryHandle;
        const sut = new BrowserFileSystem(root);

        // Act
        const [result, expected] = await Promise.all([
          sut.tryLstat('present.bin'),
          sut.lstat('present.bin'),
        ]);

        // Assert
        expect(result).toEqual(expected);
      });
    });

    describe('When tryReadUtf8 is called', () => {
      it('Then it equals readUtf8', async () => {
        // Arrange
        const root = {
          getFileHandle: async () => presentFileHandle('hello'),
        } as unknown as FileSystemDirectoryHandle;
        const sut = new BrowserFileSystem(root);

        // Act
        const [result, expected] = await Promise.all([
          sut.tryReadUtf8('present.txt'),
          sut.readUtf8('present.txt'),
        ]);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a directory', () => {
    describe('When tryLstat is called', () => {
      it('Then it equals lstat', async () => {
        // Arrange
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        const root = directory({ dir: directory({}) });
        const sut = new BrowserFileSystem(root);

        // Act
        let result: Awaited<ReturnType<BrowserFileSystem['tryLstat']>>;
        let expected: Awaited<ReturnType<BrowserFileSystem['lstat']>>;
        try {
          result = await sut.tryLstat('dir');
          expected = await sut.lstat('dir');
        } finally {
          nowSpy.mockRestore();
        }

        // Assert
        expect(result).toEqual(expected);
      });
    });

    describe('When tryReadUtf8 is called', () => {
      it('Then it resolves undefined — readUtf8 refuses FILE_NOT_FOUND on a directory on this adapter', async () => {
        // Arrange
        const root = directory({ dir: directory({}) });
        const sut = new BrowserFileSystem(root);

        // Act
        const result = await sut.tryReadUtf8('dir');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('BrowserFileSystem directory-handle cache', () => {
  describe('Given a file resolved under one cached parent directory, When reading it twice', () => {
    it('Then a second read under the same parent walks zero directory handles', async () => {
      // Arrange
      const sub = directory({ 'file.txt': 'file' });
      const root = directory({ sub });
      const sut = new BrowserFileSystem(root);

      // Act
      await sut.read('sub/file.txt');
      await sut.read('sub/file.txt');

      // Assert
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(1);
    });
  });

  describe('Given a file resolved two directory levels deep, When reading it twice', () => {
    it('Then a second read under the same parent walks zero directory handles at either level', async () => {
      // Arrange
      const nested = directory({ 'file.txt': 'file' });
      const sub = directory({ nested });
      const root = directory({ sub });
      const sut = new BrowserFileSystem(root);

      // Act
      await sut.read('sub/nested/file.txt');
      await sut.read('sub/nested/file.txt');

      // Assert
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(1);
      expect(sub.getDirectoryHandle).toHaveBeenCalledTimes(1);
    });
  });

  const withRemoveEntry = (
    handle: FileSystemDirectoryHandle,
  ): FileSystemDirectoryHandle & { removeEntry: ReturnType<typeof vi.fn> } => {
    const removable = handle as FileSystemDirectoryHandle & {
      removeEntry: ReturnType<typeof vi.fn>;
    };
    removable.removeEntry = vi.fn(async () => {});
    return removable;
  };

  describe('Given a cached parent directory removed by rm, When reading under it again', () => {
    it('Then the next read under it walks the directory handle again', async () => {
      // Arrange
      const sub = directory({ 'file.txt': 'file' });
      const root = withRemoveEntry(directory({ sub }));
      const sut = new BrowserFileSystem(root);
      await sut.read('sub/file.txt');

      // Act
      await sut.rm('sub');
      await sut.read('sub/file.txt');

      // Assert
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(2);
    });
  });

  describe('Given a cached parent directory nested under an ancestor removed by rm, When reading under the nested parent again', () => {
    it('Then the next read under the nested parent walks every directory handle again', async () => {
      // Arrange
      const nested = directory({ 'file.txt': 'file' });
      const sub = directory({ nested });
      const root = withRemoveEntry(directory({ sub }));
      const sut = new BrowserFileSystem(root);
      await sut.read('sub/nested/file.txt');

      // Act
      await sut.rm('sub');
      await sut.read('sub/nested/file.txt');

      // Assert
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(2);
      expect(sub.getDirectoryHandle).toHaveBeenCalledTimes(2);
    });
  });

  describe('Given a cached parent directory nested under an ancestor removed by rmRecursive, When reading under the nested parent again', () => {
    it('Then the next read under the nested parent walks every directory handle again', async () => {
      // Arrange
      const nested = directory({ 'file.txt': 'file' });
      const sub = directory({ nested });
      const root = withRemoveEntry(directory({ sub }));
      const sut = new BrowserFileSystem(root);
      await sut.read('sub/nested/file.txt');

      // Act
      await sut.rmRecursive('sub');
      await sut.read('sub/nested/file.txt');

      // Assert
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(2);
      expect(sub.getDirectoryHandle).toHaveBeenCalledTimes(2);
    });
  });

  describe('Given a rename of a file inside a cached parent directory, When reading the renamed-from path again', () => {
    it('Then the sibling parent cache is left intact — invalidation is scoped, not a blanket clear', async () => {
      // Arrange
      const sub = directory({ 'a.txt': 'file', 'b.txt': 'file' });
      const root = withRemoveEntry(directory({ sub }));
      const permissiveSub = sub as FileSystemDirectoryHandle & {
        getFileHandle: ReturnType<typeof vi.fn>;
      };
      const writableFile = {
        getFile: async () => new Blob([new Uint8Array([1])]),
        move: async () => undefined,
      } as unknown as FileSystemFileHandle;
      permissiveSub.getFileHandle = vi.fn(async () => writableFile);
      const sut = new BrowserFileSystem(root);
      await sut.read('sub/a.txt');

      // Act
      await sut.rename('sub/a.txt', 'sub/b.txt');
      await sut.read('sub/a.txt');

      // Assert — 'sub' itself was never a rename target, so its cache entry
      // survives: the walk to it happens exactly once, not once per read.
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(1);
    });
  });

  const CACHED_PARENT_COUNT = 600;

  /** `ancestor/d{index}/nested/file.txt` per index — each read caches the
   *  distinct parent key `ancestor/d{index}/nested`, well past the handle-cache
   *  LRU's entry cap, so the earliest-inserted parents are evicted by the time
   *  every index has been read once. */
  const buildNestedParentFixture = (): {
    readonly root: FileSystemDirectoryHandle & { readonly removeEntry: ReturnType<typeof vi.fn> };
    readonly parents: ReadonlyArray<FileSystemDirectoryHandle>;
  } => {
    const parents: FileSystemDirectoryHandle[] = [];
    const ancestorChildren: Record<string, FileSystemDirectoryHandle> = {};
    for (let index = 0; index < CACHED_PARENT_COUNT; index += 1) {
      const nested = directory({ 'file.txt': 'file' });
      const parent = directory({ nested });
      parents.push(parent);
      ancestorChildren[`d${index}`] = parent;
    }
    const ancestor = directory(ancestorChildren);
    const root = withRemoveEntry(directory({ ancestor }));
    return { root, parents };
  };

  const readNestedParent = (sut: BrowserFileSystem, index: number): Promise<Uint8Array> =>
    sut.read(`ancestor/d${index}/nested/file.txt`);

  const directoryHandleCalls = (handle: FileSystemDirectoryHandle): number =>
    (handle.getDirectoryHandle as ReturnType<typeof vi.fn>).mock.calls.length;

  describe('Given more distinct nested parent directories read than the handle-cache LRU holds', () => {
    describe('When an early parent — already evicted by the entry cap — is read again', () => {
      it('Then it walks the directory handles again rather than serving a stale cache hit', async () => {
        // Arrange
        const { root, parents } = buildNestedParentFixture();
        const sut = new BrowserFileSystem(root);
        for (let index = 0; index < CACHED_PARENT_COUNT; index += 1) {
          await readNestedParent(sut, index);
        }
        const evictedParent = parents[0];
        if (evictedParent === undefined) throw new Error('fixture invariant: parents[0] missing');
        const callsBeforeReread = directoryHandleCalls(evictedParent);

        // Act
        await readNestedParent(sut, 0);

        // Assert — d0 was cached first and the LRU holds far fewer than
        // CACHED_PARENT_COUNT entries, so it was evicted long before this
        // re-read; a cache hit would leave the walk count unchanged.
        expect(directoryHandleCalls(evictedParent)).toBeGreaterThan(callsBeforeReread);
      });
    });

    describe('When the shared ancestor is invalidated, then a still-resident parent is read again', () => {
      it('Then the resident entry is dropped too and the read walks again', async () => {
        // Arrange
        const { root, parents } = buildNestedParentFixture();
        const sut = new BrowserFileSystem(root);
        for (let index = 0; index < CACHED_PARENT_COUNT; index += 1) {
          await readNestedParent(sut, index);
        }
        const lastIndex = CACHED_PARENT_COUNT - 1;
        const residentParent = parents[lastIndex];
        if (residentParent === undefined) {
          throw new Error('fixture invariant: last parent missing');
        }
        const callsBeforeInvalidate = directoryHandleCalls(residentParent);

        // Act — the most recently cached parent is still resident (unlike d0
        // above), so without invalidation a repeat read would hit the cache.
        await sut.rm('ancestor');
        await readNestedParent(sut, lastIndex);

        // Assert
        expect(directoryHandleCalls(residentParent)).toBeGreaterThan(callsBeforeInvalidate);
      });
    });
  });
});

describe('BrowserFileSystem rmdir', () => {
  const codeOf = async (run: () => Promise<void>): Promise<unknown> => {
    try {
      await run();
    } catch (err) {
      return err instanceof TsgitError ? errorDataCode(err) : err;
    }
    return undefined;
  };

  const removable = (
    children: Readonly<Record<string, 'file' | FileSystemDirectoryHandle>>,
    removeEntry: () => Promise<void> = async () => {},
  ): FileSystemDirectoryHandle & { removeEntry: ReturnType<typeof vi.fn> } =>
    Object.assign(directory(children), { removeEntry: vi.fn(removeEntry) });

  describe('Given an empty directory, When rmdir', () => {
    it('Then removes the entry by name without the recursive option', async () => {
      // Arrange
      const root = removable({ sub: directory({}) });
      const sut = new BrowserFileSystem(root);

      // Act
      await sut.rmdir('sub');

      // Assert
      expect(root.removeEntry.mock.calls).toEqual([['sub']]);
    });
  });

  describe('Given a file, When rmdir', () => {
    it('Then refuses NOT_A_DIRECTORY and removes nothing', async () => {
      // Arrange
      const root = removable({ leaf: 'file' });
      const sut = new BrowserFileSystem(root);

      // Act
      const result = await codeOf(() => sut.rmdir('leaf'));

      // Assert
      expect(result).toBe('NOT_A_DIRECTORY');
      expect(root.removeEntry).not.toHaveBeenCalled();
    });
  });

  describe('Given an absent path, When rmdir', () => {
    it('Then refuses FILE_NOT_FOUND and removes nothing', async () => {
      // Arrange
      const root = removable({});
      const sut = new BrowserFileSystem(root);

      // Act
      const result = await codeOf(() => sut.rmdir('gone'));

      // Assert
      expect(result).toBe('FILE_NOT_FOUND');
      expect(root.removeEntry).not.toHaveBeenCalled();
    });
  });

  describe('Given a non-empty directory whose removal rejects InvalidModificationError, When rmdir', () => {
    it('Then refuses DIRECTORY_NOT_EMPTY', async () => {
      // Arrange
      const root = removable({ sub: directory({}) }, () =>
        Promise.reject(rejectionNamed('InvalidModificationError')),
      );
      const sut = new BrowserFileSystem(root);

      // Act
      const result = await codeOf(() => sut.rmdir('sub'));

      // Assert
      expect(result).toBe('DIRECTORY_NOT_EMPTY');
    });
  });

  describe('Given a directory whose removal rejects NotFoundError, When rmdir', () => {
    it('Then refuses FILE_NOT_FOUND', async () => {
      // Arrange
      const root = removable({ sub: directory({}) }, () =>
        Promise.reject(rejectionNamed('NotFoundError')),
      );
      const sut = new BrowserFileSystem(root);

      // Act
      const result = await codeOf(() => sut.rmdir('sub'));

      // Assert
      expect(result).toBe('FILE_NOT_FOUND');
    });
  });

  describe('Given the root path, When rmdir', () => {
    it('Then refuses PERMISSION_DENIED', async () => {
      // Arrange
      const sut = new BrowserFileSystem(removable({}));

      // Act
      const result = await codeOf(() => sut.rmdir(''));

      // Assert
      expect(result).toBe('PERMISSION_DENIED');
    });
  });

  describe('Given a cached parent directory removed by rmdir, When reading under it again', () => {
    it('Then the next read under it walks the directory handle again', async () => {
      // Arrange
      const sub = directory({ 'file.txt': 'file' });
      const root = removable({ sub });
      const sut = new BrowserFileSystem(root);
      await sut.read('sub/file.txt');

      // Act
      await sut.rmdir('sub');
      await sut.read('sub/file.txt');

      // Assert
      expect(root.getDirectoryHandle).toHaveBeenCalledTimes(3);
    });
  });
});

describe('BrowserFileSystem write / writeStream — resolves the written stat', () => {
  const LAST_MODIFIED = 1_700_000_000_000;

  // A root holding one file whose size follows what was written to it.
  const rootWithFile = (): FileSystemDirectoryHandle => {
    let size = 0;
    const fileHandle = {
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => {
          size += chunk.length;
        },
        close: async () => undefined,
      }),
      getFile: async () => ({ size, lastModified: LAST_MODIFIED }),
    };
    return { getFileHandle: async () => fileHandle } as unknown as FileSystemDirectoryHandle;
  };

  describe('Given a root-level file', () => {
    describe('When write is called', () => {
      it('Then the result is what lstat reports for the written path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootWithFile());

        // Act
        const result = await sut.write('f', new Uint8Array([1, 2, 3]), { mode: 0o777 });

        // Assert
        expect(result).toEqual(await sut.lstat('f'));
        expect(result.size).toBe(3);
        expect(result.isFile).toBe(true);
        expect(result.mtimeMs).toBe(LAST_MODIFIED);
      });
    });

    describe('When writeStream is called with two chunks', () => {
      it('Then the result is the lstat of the written path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootWithFile());
        async function* source() {
          yield new Uint8Array([1, 2]);
          yield new Uint8Array([3]);
        }

        // Act
        const result = await sut.writeStream('f', source());

        // Assert
        expect(result).toEqual(await sut.lstat('f'));
        expect(result.size).toBe(3);
      });
    });
  });
});

describe('BrowserFileSystem append', () => {
  describe('Given a file already holding three bytes', () => {
    describe('When append is called', () => {
      it('Then the data is written once at the end of the kept content', async () => {
        // Arrange
        const createWritableOptions: unknown[] = [];
        const written: unknown[] = [];
        const close = vi.fn(async () => undefined);
        const fileHandle = {
          getFile: async () => ({ size: 3 }),
          createWritable: async (options: unknown) => {
            createWritableOptions.push(options);
            return {
              write: async (chunk: unknown) => {
                written.push(chunk);
              },
              close,
            };
          },
        };
        const sut = new BrowserFileSystem({
          getFileHandle: async () => fileHandle,
        } as unknown as FileSystemDirectoryHandle);
        const data = new Uint8Array([0xe9, 0x0a]);

        // Act
        await sut.append('f', data);

        // Assert
        expect(createWritableOptions).toEqual([{ keepExistingData: true }]);
        expect(written).toEqual([{ type: 'write', position: 3, data }]);
        expect(close).toHaveBeenCalledTimes(1);
      });
    });
  });
});

// A root whose files appear when they are created. `closing` holds back the close of a file;
// `events` tells the order.
const growingRoot = (closing: Readonly<Record<string, Promise<void>>> = {}) => {
  const created: string[] = [];
  const events: string[] = [];
  const handleOf = (name: string) => ({
    createWritable: async () => ({
      write: async () => undefined,
      close: async () => {
        await closing[name];
        events.push(`closed ${name}`);
      },
    }),
    getFile: async () => ({}),
  });
  const getFileHandle = async (name: string, options?: { readonly create?: boolean }) => {
    if (created.includes(name)) return handleOf(name);
    if (options?.create !== true) throw rejectionNamed('NotFoundError');
    created.push(name);
    return handleOf(name);
  };
  return { root: { getFileHandle } as unknown as FileSystemDirectoryHandle, created, events };
};

// Two spellings of one name: the plain case, three pairs that each need one step of the fold that
// the others do not, then names whose lone surrogates the store does not tell apart.
const SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ['Foo', 'foo'],
  ['\u00e9', 'e\u0301'],
  ['\u00b5', '\u03bc'],
  ['\u00df', '\u1e9e'],
  ['s\ud800', 's\ud801'],
  ['s\ud800', 's\ufffd'],
  ['\ud800s\udc00', '\ufffds\ufffd'],
];

// A root whose file fails at one step of its creation. As in the engines, an open writable
// keeps the entry from being removed.
const rootFailingAt = (
  step: 'createWritable' | 'write' | 'close' | 'none',
  fault: unknown,
  undo: { readonly abort?: unknown; readonly removal?: unknown } = {},
) => {
  const entries: string[] = [];
  let isOpen = false;
  const failAt = (current: typeof step): void => {
    if (current === step) throw fault;
  };
  const writable = {
    write: async () => failAt('write'),
    close: async () => {
      failAt('close');
      isOpen = false;
    },
    abort: async () => {
      await Promise.resolve();
      isOpen = false;
      if (undo.abort !== undefined) throw undo.abort;
    },
  };
  const handle = {
    createWritable: async () => {
      failAt('createWritable');
      isOpen = true;
      return writable;
    },
    getFile: async () => ({}),
  };
  const root = {
    getFileHandle: async (name: string, options?: { readonly create?: boolean }) => {
      if (entries.includes(name)) return handle;
      if (options?.create !== true) throw rejectionNamed('NotFoundError');
      entries.push(name);
      return handle;
    },
    removeEntry: async (name: string) => {
      if (undo.removal !== undefined) throw undo.removal;
      if (isOpen) throw rejectionNamed('NoModificationAllowedError');
      entries.splice(entries.indexOf(name), 1);
    },
  };
  return { root: root as unknown as FileSystemDirectoryHandle, entries };
};

const FILL_STEPS = ['createWritable', 'write', 'close'] as const;

describe('BrowserFileSystem writeExclusive', () => {
  describe('Given two calls at once on one path', () => {
    describe('When both write', () => {
      it('Then one fulfils and the other rejects with FILE_EXISTS on the path asked', async () => {
        // Arrange
        const sut = new BrowserFileSystem(growingRoot().root);
        const data = new Uint8Array([1]);

        // Act
        const result = await Promise.allSettled([
          sut.writeExclusive('f', data),
          sut.writeExclusive('f', data),
        ]);

        // Assert
        expect(result.map((settled) => settled.status)).toEqual(['fulfilled', 'rejected']);
        const caught = (result[1] as PromiseRejectedResult).reason;
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_EXISTS', path: 'f' });
      });
    });

    describe('When the winner has not closed its file yet', () => {
      it("Then the refused call settles after the winner's close", async () => {
        // Arrange
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { root, events } = growingRoot({ f: held });
        const sut = new BrowserFileSystem(root);
        const data = new Uint8Array([1]);

        // Act
        const winner = sut.writeExclusive('f', data);
        const loser = sut.writeExclusive('f', data).catch(() => {
          events.push('refused');
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        release();
        await Promise.all([winner, loser]);

        // Assert
        expect(events).toEqual(['closed f', 'refused']);
      });
    });
  });

  describe.each(SPELLINGS)('Given the spellings %j and %j of one name', (first, second) => {
    describe('When each is created', () => {
      it('Then both ask for the same lock', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(growingRoot().root);
        const data = new Uint8Array([1]);

        // Act
        await sut.writeExclusive(first, data);
        await sut.writeExclusive(second, data);

        // Assert
        expect(asked[0]?.name).toMatch(REPLACE_PREFIX);
        expect(asked[1]).toEqual(asked[0]);
      });
    });
  });

  describe('Given a browser without Web Locks', () => {
    describe('When creating a file', () => {
      it('Then throws UNSUPPORTED_OPERATION and creates no file', async () => {
        // Arrange
        vi.stubGlobal('navigator', {});
        const { root, created } = growingRoot();
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'writeExclusive',
          reason: 'the browser has no Web Locks',
        });
        expect(created).toEqual([]);
      });
    });
  });

  describe('Given a name with a character of two surrogates', () => {
    describe('When it is created', () => {
      it('Then its lock keeps that character', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(growingRoot().root);

        // Act
        await sut.writeExclusive('s\u{1f600}', new Uint8Array([1]));

        // Assert
        expect(asked.map(({ name }) => name)).toEqual(['tsgit:replace:S\u{1f600}']);
      });
    });
  });

  describe('Given a file whose close is held back', () => {
    describe('When another name is created', () => {
      it('Then the other file is closed first', async () => {
        // Arrange
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { root, events } = growingRoot({ a: held });
        const sut = new BrowserFileSystem(root);
        const data = new Uint8Array([1]);

        // Act
        const first = sut.writeExclusive('a', data);
        await sut.writeExclusive('b', data);
        release();
        await first;

        // Assert
        expect(events).toEqual(['closed b', 'closed a']);
      });
    });
  });

  describe('Given a leaf starting with a dash', () => {
    describe('When creating it', () => {
      it('Then the file is created', async () => {
        // Arrange
        const { root, created } = growingRoot();
        const sut = new BrowserFileSystem(root);

        // Act
        await sut.writeExclusive('-x', new Uint8Array([1]));

        // Assert
        expect(created).toEqual(['-x']);
      });
    });
  });

  describe('Given a look the store refuses', () => {
    describe('When creating the file', () => {
      it('Then passes that rejection on and creates no file', async () => {
        // Arrange
        const rejection = rejectionNamed('NotAllowedError');
        const created: string[] = [];
        const sut = new BrowserFileSystem({
          getFileHandle: async (name: string, options?: { readonly create?: boolean }) => {
            if (options?.create !== true) throw rejection;
            created.push(name);
          },
        } as unknown as FileSystemDirectoryHandle);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(rejection);
        expect(created).toEqual([]);
      });
    });
  });

  describe.each(FILL_STEPS)('Given a store that fails at %s', (step) => {
    describe('When creating a file', () => {
      it('Then that rejection goes out and nothing stays at the path', async () => {
        // Arrange
        const fault = rejectionNamed('QuotaExceededError');
        const { root, entries } = rootFailingAt(step, fault);
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(fault);
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a store that refuses the look at the file once closed', () => {
    describe('When creating a file', () => {
      it('Then that rejection goes out and nothing stays at the path', async () => {
        // Arrange
        const rejection = rejectionNamed('NotAllowedError');
        const store = sharedStore();
        const sut = new BrowserFileSystem(
          store.page((call) => {
            if (call === 'getFile f') throw rejection;
          }),
        );

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(rejection);
        expect(store.calls).toContain('close f');
        expect(store.bytesOf('f')).toBeUndefined();
      });
    });
  });

  describe('Given a store that refuses the entry of a new file', () => {
    describe('When creating a file', () => {
      it('Then that rejection goes out and no removal is asked', async () => {
        // Arrange
        const rejection = rejectionNamed('NotAllowedError');
        const removeEntry = vi.fn();
        const sut = new BrowserFileSystem({
          getFileHandle: async (_name: string, options?: { readonly create?: boolean }) => {
            throw options?.create === true ? rejection : rejectionNamed('NotFoundError');
          },
          removeEntry,
        } as unknown as FileSystemDirectoryHandle);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(rejection);
        expect(removeEntry).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a failed write whose abort is held back', () => {
    describe('When creating a file', () => {
      it('Then the removal is asked once the abort has ended', async () => {
        // Arrange
        const store = sharedStore();
        const abort = holdAt('abort f');
        const sut = new BrowserFileSystem(
          store.page((call) => {
            if (call === 'write f') throw QUOTA;
            return abort.before(call);
          }),
        );

        // Act
        const creating = Promise.allSettled([sut.writeExclusive('f', new Uint8Array([1]))]);
        await nextTurn();
        const whileHeld = [...store.calls];
        abort.release();
        const [result] = await creating;

        // Assert
        expect(whileHeld.at(-1)).toBe('abort f');
        expect(result).toEqual({ status: 'rejected', reason: QUOTA });
        expect(store.calls.at(-1)).toBe('removeEntry f');
        expect(store.bytesOf('f')).toBeUndefined();
      });
    });
  });

  describe('Given a file already at the path', () => {
    describe('When creating it again', () => {
      it('Then throws FILE_EXISTS and the file stays', async () => {
        // Arrange
        const { root, entries } = rootFailingAt('none', undefined);
        const sut = new BrowserFileSystem(root);
        await sut.writeExclusive('f', new Uint8Array([1]));

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([2]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_EXISTS', path: 'f' });
        expect(entries).toEqual(['f']);
      });
    });
  });

  describe('Given a failed file the store does not remove', () => {
    describe('When creating it', () => {
      it('Then an AggregateError carries the rejection, then the one of the removal', async () => {
        // Arrange
        const fault = rejectionNamed('QuotaExceededError');
        const removal = rejectionNamed('NoModificationAllowedError');
        const { root } = rootFailingAt('write', fault, { removal });
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors).toEqual([fault, removal]);
        expect((caught as AggregateError).message).toBe(
          'f could not be written, and its unfinished file could not be removed',
        );
      });
    });
  });

  describe('Given a failed file that is gone before its removal', () => {
    describe('When creating it', () => {
      it('Then the first rejection goes out', async () => {
        // Arrange
        const fault = rejectionNamed('QuotaExceededError');
        const removal = rejectionNamed('NotFoundError');
        const sut = new BrowserFileSystem(rootFailingAt('write', fault, { removal }).root);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(fault);
      });
    });
  });

  describe('Given a failed file whose writable does not abort', () => {
    describe('When creating it', () => {
      it('Then nothing stays at the path and the rejection of the abort goes out beside the first', async () => {
        // Arrange
        const fault = rejectionNamed('QuotaExceededError');
        const abort = rejectionNamed('InvalidStateError');
        const { root, entries } = rootFailingAt('write', fault, { abort });
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors).toEqual([fault, abort]);
        expect((caught as AggregateError).message).toBe(
          'f could not be written, and its writable could not be aborted',
        );
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a failed file whose writable does not abort and that the store does not remove', () => {
    describe('When creating it', () => {
      it('Then an AggregateError carries the three rejections, each told in its message', async () => {
        // Arrange
        const fault = rejectionNamed('QuotaExceededError');
        const abort = rejectionNamed('InvalidStateError');
        const removal = rejectionNamed('NoModificationAllowedError');
        const sut = new BrowserFileSystem(rootFailingAt('write', fault, { abort, removal }).root);

        // Act
        let caught: unknown;
        try {
          await sut.writeExclusive('f', new Uint8Array([1]));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors).toEqual([fault, abort, removal]);
        expect((caught as AggregateError).message).toBe(
          'f could not be written, and its writable could not be aborted, and its unfinished file could not be removed',
        );
      });
    });
  });
});

// One look at a file: its date, its content, and how its bytes are read.
const fileSeen = (
  lastModified: number,
  content: string,
  readBytes?: () => Promise<Uint8Array>,
): File => {
  const bytes = encode(content);
  const arrayBuffer = async (): Promise<ArrayBuffer> =>
    new Uint8Array(await (readBytes?.() ?? Promise.resolve(bytes))).buffer;
  return {
    lastModified,
    size: bytes.length,
    arrayBuffer,
    text: async () => new TextDecoder().decode(await arrayBuffer()),
    slice: (from: number, to: number) => fileSeen(lastModified, content.slice(from, to), readBytes),
  } as unknown as File;
};

const unreadable =
  (rejection: unknown): (() => Promise<Uint8Array>) =>
  () =>
    Promise.reject(rejection);

type Look = File | { readonly name: string };

// A root whose file answers one look after the other, and holds no directory.
const rootLooking = (looks: ReadonlyArray<Look>): FileSystemDirectoryHandle => {
  const remaining = [...looks];
  const getFile = async (): Promise<File> => {
    const look = remaining.shift();
    if (look === undefined) throw new Error('no look left');
    if ('arrayBuffer' in look) return look;
    throw look;
  };
  return {
    getFileHandle: async () => ({ getFile }),
    getDirectoryHandle: async () => {
      throw rejectionNamed('NotFoundError');
    },
  } as unknown as FileSystemDirectoryHandle;
};

interface Read {
  readonly name: string;
  readonly invoke: (sut: BrowserFileSystem, size: number) => Promise<string>;
}

const decoded = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const READS: ReadonlyArray<Read> = [
  { name: 'read', invoke: async (sut) => decoded(await sut.read('f')) },
  { name: 'readUtf8', invoke: (sut) => sut.readUtf8('f') },
  { name: 'readSlice', invoke: async (sut, size) => decoded(await sut.readSlice('f', 0, size)) },
];

interface SecondLook {
  readonly difference: string;
  readonly lastModified: number;
  readonly content: string;
}

const SECOND_LOOKS: ReadonlyArray<SecondLook> = [
  { difference: 'another date', lastModified: 2, content: 'two' },
  { difference: 'another size', lastModified: 1, content: 'three' },
  { difference: 'the same date and size', lastModified: 1, content: 'two' },
];

const CHANGED_TWICE: ReadonlyArray<SecondLook> = [
  { difference: 'the date only', lastModified: 2, content: 'two' },
  { difference: 'the size only', lastModified: 1, content: 'three' },
];

const failing = (lastModified: number): File =>
  fileSeen(lastModified, 'one', unreadable(rejectionNamed('NotReadableError')));

interface Lookup {
  readonly name: string;
  readonly invoke: (sut: BrowserFileSystem) => Promise<unknown>;
}

const LOOKUPS: ReadonlyArray<Lookup> = [
  ...READS.map(({ name, invoke }) => ({
    name,
    invoke: (sut: BrowserFileSystem) => invoke(sut, 0),
  })),
  { name: 'stat', invoke: (sut) => sut.stat('f') },
];

describe('BrowserFileSystem read of a replaced file', () => {
  describe.each(READS)(
    'Given a file that stops being readable, When $name meets it',
    ({ invoke }) => {
      it.each(SECOND_LOOKS)(
        'Then it gives the file of a second look with $difference',
        async ({ lastModified, content }) => {
          // Arrange
          const sut = new BrowserFileSystem(
            rootLooking([
              fileSeen(1, 'one', unreadable(rejectionNamed('NotReadableError'))),
              fileSeen(lastModified, content),
            ]),
          );

          // Act
          const result = await invoke(sut, content.length);

          // Assert
          expect(result).toBe(content);
        },
      );
    },
  );

  describe.each(READS)('Given a file that never reads, When $name meets it', ({ invoke }) => {
    it('Then the rejection of the second look at the unchanged file goes out', async () => {
      // Arrange
      const first = rejectionNamed('NotReadableError');
      const second = rejectionNamed('AbortError');
      const sut = new BrowserFileSystem(
        rootLooking([
          fileSeen(1, 'one', unreadable(first)),
          fileSeen(1, 'one', unreadable(second)),
        ]),
      );

      // Act
      let caught: unknown;
      try {
        await invoke(sut, 3);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBe(second);
    });
  });

  describe.each(READS)(
    'Given a file replaced twice in a row, When $name meets it',
    ({ invoke }) => {
      it.each(CHANGED_TWICE)(
        'Then it gives the third file after looks that differ by $difference',
        async ({ lastModified, content }) => {
          // Arrange
          const sut = new BrowserFileSystem(
            rootLooking([
              fileSeen(1, 'one', unreadable(rejectionNamed('NotReadableError'))),
              fileSeen(lastModified, content, unreadable(rejectionNamed('NotReadableError'))),
              fileSeen(3, 'last'),
            ]),
          );

          // Act
          const result = await invoke(sut, 4);

          // Assert
          expect(result).toBe('last');
        },
      );
    },
  );

  const short = async (): Promise<Uint8Array> => encode('ab');

  describe.each(READS)(
    'Given a look that gives fewer bytes than its size, When $name meets it',
    ({ invoke }) => {
      it('Then it gives the file of a second look', async () => {
        // Arrange
        const sut = new BrowserFileSystem(
          rootLooking([fileSeen(1, 'abcd', short), fileSeen(2, 'full')]),
        );

        // Act
        const result = await invoke(sut, 4);

        // Assert
        expect(result).toBe('full');
      });
    },
  );

  describe.each(READS)(
    'Given an unchanged file that always reads short, When $name meets it',
    ({ invoke }) => {
      it('Then it throws an error that counts the bytes read', async () => {
        // Arrange
        const sut = new BrowserFileSystem(
          rootLooking([fileSeen(1, 'abcd', short), fileSeen(1, 'abcd', short)]),
        );

        // Act
        let caught: unknown;
        try {
          await invoke(sut, 4);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(TsgitError);
        expect((caught as Error).message).toBe('read 2 bytes of 4');
      });
    },
  );

  describe.each(LOOKUPS)(
    'Given a file removed under the look, When $name meets it',
    ({ invoke }) => {
      it('Then it throws FILE_NOT_FOUND carrying the path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootLooking([rejectionNamed('NotFoundError')]));

        // Act
        let caught: unknown;
        try {
          await invoke(sut);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    },
  );

  describe.each(LOOKUPS)(
    'Given an empty file gone at the second look, When $name meets it',
    ({ invoke }) => {
      it('Then it throws FILE_NOT_FOUND carrying the path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(
          rootLooking([fileSeen(1, ''), rejectionNamed('NotFoundError')]),
        );

        // Act
        let caught: unknown;
        try {
          await invoke(sut);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    },
  );

  describe.each(LOOKUPS)('Given a lookup the store refuses, When $name meets it', ({ invoke }) => {
    it('Then the same rejection goes out', async () => {
      // Arrange
      const refusal = rejectionNamed('NotAllowedError');
      const sut = new BrowserFileSystem(rootLooking([refusal]));

      // Act
      let caught: unknown;
      try {
        await invoke(sut);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBe(refusal);
    });
  });

  describe.each(READS)(
    'Given a directory that takes the place of a file that stops being readable, When $name meets it',
    ({ invoke }) => {
      it('Then it throws FILE_NOT_FOUND, though the old handle gives an empty file', async () => {
        // Arrange
        const looks = [failing(1), fileSeen(2, ''), fileSeen(2, '')];
        const held = { getFile: async () => looks.shift() };
        const getFileHandle = vi
          .fn()
          .mockResolvedValueOnce(held)
          .mockRejectedValue(rejectionNamed('TypeMismatchError'));
        const sut = new BrowserFileSystem({
          getFileHandle,
        } as unknown as FileSystemDirectoryHandle);

        // Act
        let caught: unknown;
        try {
          await invoke(sut, 3);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    },
  );

  describe('Given a file of six bytes', () => {
    describe('When readSlice asks for three from the third one on', () => {
      it('Then it gives those three', async () => {
        // Arrange
        const sut = new BrowserFileSystem(
          rootLooking([fileSeen(1, 'abcdef'), fileSeen(1, 'abcdef')]),
        );

        // Act
        const result = await sut.readSlice('f', 2, 3);

        // Assert
        expect(decoded(result)).toBe('cde');
      });
    });
  });

  describe.each(READS)('Given a file seen empty twice, When $name meets it', ({ invoke }) => {
    it('Then it gives no bytes', async () => {
      // Arrange
      const sut = new BrowserFileSystem(rootLooking([fileSeen(1, ''), fileSeen(1, '')]));

      // Act
      const result = await invoke(sut, 0);

      // Assert
      expect(result).toBe('');
    });
  });
});

// A root with the file `a.lock`, whose handle has the given members, beside `children`.
const rootWithSource = (source: object, children: Parameters<typeof directory>[0] = {}) => {
  const root = directory(children);
  const lookUp = root.getFileHandle as (name: string) => Promise<unknown>;
  return Object.assign(root, {
    getFileHandle: vi.fn((name: string) =>
      name === 'a.lock' ? Promise.resolve(source) : lookUp(name),
    ),
    removeEntry: vi.fn(async () => undefined),
  });
};

const movable = (move: (...args: unknown[]) => Promise<void>) => ({
  ...fileHandle,
  createWritable: vi.fn(),
  move: vi.fn(move),
});

const MEMBERS = ['rename', 'atomicRename'] as const;

interface MoveRefusal {
  readonly name: string;
  readonly target: string;
  readonly children: Parameters<typeof directory>[0];
  readonly code: string;
  readonly path: string;
}

const FREE = { target: 'a free target', children: {} };
const TAKEN = { target: 'a file at the target', children: { a: 'file' } } as const;

const MOVE_REFUSALS: ReadonlyArray<MoveRefusal> = [
  { name: 'InvalidModificationError', ...TAKEN, code: 'PERMISSION_DENIED', path: 'a' },
  { name: 'InvalidModificationError', ...FREE, code: 'PERMISSION_DENIED', path: 'a.lock' },
  { name: 'NoModificationAllowedError', ...TAKEN, code: 'PERMISSION_DENIED', path: 'a' },
  { name: 'NoModificationAllowedError', ...FREE, code: 'PERMISSION_DENIED', path: 'a.lock' },
  { name: 'NotFoundError', ...FREE, code: 'FILE_NOT_FOUND', path: 'a' },
];

describe('BrowserFileSystem rename', () => {
  describe.each(MEMBERS)('Given a file and a free target, When %s is called unbound', (member) => {
    it('Then the handle is moved, with nothing written or removed', async () => {
      // Arrange
      const source = movable(async () => undefined);
      const root = rootWithSource(source);
      const sut = new BrowserFileSystem(root);
      const { [member]: moved } = sut;

      // Act
      await moved('a.lock', 'a');

      // Assert
      expect(source.move.mock.calls).toEqual([[root, 'a']]);
      expect(source.createWritable).not.toHaveBeenCalled();
      expect(root.removeEntry).not.toHaveBeenCalled();
    });
  });

  describe('Given a directory at the target', () => {
    describe('When a file is renamed onto it', () => {
      it('Then throws PERMISSION_DENIED on the target and moves nothing', async () => {
        // Arrange
        const source = movable(async () => undefined);
        const sut = new BrowserFileSystem(rootWithSource(source, { a: directory({}) }));

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('PERMISSION_DENIED');
        if (data.code === 'PERMISSION_DENIED') expect(data.path).toBe('a');
        expect(source.move).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a look at the target the store refuses', () => {
    describe('When a file is renamed onto it', () => {
      it('Then passes that rejection on and moves nothing', async () => {
        // Arrange
        const rejection = rejectionNamed('NotAllowedError');
        const source = movable(async () => undefined);
        const root = rootWithSource(source);
        root.getFileHandle.mockImplementation(async (name: string) => {
          if (name !== 'a.lock') throw rejection;
          return source;
        });
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(rejection);
        expect(source.move).not.toHaveBeenCalled();
      });
    });
  });

  describe.each(MOVE_REFUSALS)('Given $target and a move that rejects $name', (refusal) => {
    const { name, children, code, path } = refusal;
    describe('When a file is renamed', () => {
      it(`Then throws ${code} on ${path}`, async () => {
        // Arrange
        const source = movable(async () => {
          throw rejectionNamed(name);
        });
        const sut = new BrowserFileSystem(rootWithSource(source, children));

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toMatchObject({ code, path });
      });
    });
  });

  describe('Given a refused move and a second look at the target the store refuses', () => {
    describe('When a file is renamed', () => {
      it('Then throws PERMISSION_DENIED on the target', async () => {
        // Arrange
        const source = movable(async () => {
          throw rejectionNamed('NoModificationAllowedError');
        });
        const root = rootWithSource(source);
        root.getFileHandle
          .mockResolvedValueOnce(source)
          .mockRejectedValueOnce(rejectionNamed('NotFoundError'))
          .mockRejectedValueOnce(rejectionNamed('NotAllowedError'));
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toMatchObject({ code: 'PERMISSION_DENIED', path: 'a' });
      });
    });
  });

  describe('Given a source gone under the move', () => {
    describe('When a file is renamed', () => {
      it('Then throws FILE_NOT_FOUND on the source', async () => {
        // Arrange
        const gone = async (): Promise<never> => {
          throw rejectionNamed('NotFoundError');
        };
        const sut = new BrowserFileSystem(rootWithSource({ ...movable(gone), getFile: gone }));

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'a.lock' });
      });
    });
  });

  describe('Given a target directory gone under the move and a source that does not open', () => {
    describe('When a file is renamed', () => {
      it('Then throws FILE_NOT_FOUND on the target', async () => {
        // Arrange
        const source = movable(async () => {
          throw rejectionNamed('NotFoundError');
        });
        const getFile = async (): Promise<never> => {
          throw rejectionNamed('NotAllowedError');
        };
        const sut = new BrowserFileSystem(rootWithSource({ ...source, getFile }));

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'a' });
      });
    });
  });

  describe('Given a target in a directory that does not exist', () => {
    describe('When a file is renamed', () => {
      it('Then the directory is created and the file moved into it', async () => {
        // Arrange
        const source = movable(async () => undefined);
        const created = directory({});
        const root = Object.assign(rootWithSource(source), {
          getDirectoryHandle: async (_name: string, options?: { readonly create?: boolean }) => {
            if (options?.create !== true) throw rejectionNamed('NotFoundError');
            return created;
          },
        });
        const sut = new BrowserFileSystem(root);

        // Act
        await sut.rename('a.lock', 'new/a');

        // Assert
        expect(source.move.mock.calls).toEqual([[created, 'a']]);
      });
    });
  });

  describe('Given a move that rejects for a cause the adapter does not know', () => {
    describe('When a file is renamed', () => {
      it('Then passes that rejection on', async () => {
        // Arrange
        const rejection = rejectionNamed('UnknownError');
        const source = movable(async () => {
          throw rejection;
        });
        const sut = new BrowserFileSystem(rootWithSource(source));

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(rejection);
      });
    });
  });

  describe('Given a browser that cannot move a file', () => {
    describe('When a file is renamed', () => {
      it('Then throws UNSUPPORTED_OPERATION and creates nothing, the directories of the target included', async () => {
        // Arrange
        const source = { ...fileHandle, createWritable: vi.fn(), move: undefined };
        const root = rootWithSource(source);
        const sut = new BrowserFileSystem(root);

        // Act
        let caught: unknown;
        try {
          await sut.rename('a.lock', 'new/a');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'rename',
          reason: 'the browser cannot move a file',
        });
        expect(root.getDirectoryHandle).not.toHaveBeenCalled();
        expect(source.createWritable).not.toHaveBeenCalled();
      });
    });
  });
});

const REPLACED_NAME = 'tsgit:replace:F';
const REPLACE_PREFIX = /^tsgit:replace:/;

const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// A root with the file `f` and the file `f.lock` to move onto it. A read, a move or a close ends
// once `release` is called; `events` tells the order.
const rootHolding = () => {
  const events: string[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readBytes = async (): Promise<Uint8Array> => {
    events.push('read starts');
    await held;
    events.push('read ends');
    return encode('one');
  };
  const move = async (): Promise<void> => {
    events.push('move starts');
    await held;
    events.push('move ends');
  };
  const createWritable = async () => ({
    write: async () => undefined,
    close: async () => {
      events.push('close starts');
      await held;
      events.push('close ends');
    },
  });
  const handles = new Map<string, object>([
    ['f', { getFile: async () => fileSeen(1, 'one', readBytes), createWritable }],
    ['f.lock', { getFile: async () => fileSeen(1, 'two'), move }],
  ]);
  const root = { getFileHandle: async (name: string) => handles.get(name) };
  return { root: root as unknown as FileSystemDirectoryHandle, events, release };
};

const streamOf = async function* (...chunks: ReadonlyArray<Uint8Array>) {
  yield* chunks;
};

interface PlainWrite {
  readonly name: string;
  readonly invoke: (sut: BrowserFileSystem, path: string) => Promise<unknown>;
}

const PLAIN_WRITES: ReadonlyArray<PlainWrite> = [
  { name: 'write', invoke: (sut, path) => sut.write(path, encode('two')) },
  { name: 'writeStream', invoke: (sut, path) => sut.writeStream(path, streamOf(encode('two'))) },
  { name: 'append', invoke: (sut, path) => sut.append(path, encode('two')) },
];

const REPORTING_WRITES = PLAIN_WRITES.filter(({ name }) => name !== 'append');

interface LockSpan extends PlainWrite {
  readonly title: string;
  readonly events: ReadonlyArray<string>;
}

const LOCK_SPANS: ReadonlyArray<LockSpan> = [
  {
    name: 'write',
    title: 'the lock is granted before the handle is asked and let go after a look at the file',
    invoke: (sut, path) => sut.write(path, encode('one')),
    events: [
      'lock granted',
      'handle asked',
      'opened',
      'wrote one',
      'closed',
      'looked',
      'lock released',
    ],
  },
  {
    name: 'writeStream',
    title: 'the lock is granted after the last chunk and let go after a look at the file',
    invoke: (sut, path) => sut.writeStream(path, streamOf(encode('o'), encode('ne'))),
    events: [
      'handle asked',
      'opened',
      'wrote o',
      'wrote one',
      'lock granted',
      'closed',
      'looked',
      'lock released',
    ],
  },
  {
    name: 'append',
    title: 'the lock is granted before the handle is asked and let go after a look at the file',
    invoke: (sut, path) => sut.append(path, encode('one')),
    events: [
      'lock granted',
      'handle asked',
      'looked',
      'opened',
      'wrote one',
      'closed',
      'looked',
      'lock released',
    ],
  },
];

type Chunk = Uint8Array | { readonly data: Uint8Array };

interface Holds {
  readonly write?: Promise<void>;
  readonly lookAfterClose?: Promise<void>;
}

const holdBack = () => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
};

// A directory whose files take what is written to them when it is closed. `holds` keeps a call
// waiting; `events` tells the order.
const directoryHolding = (contents: Readonly<Record<string, string>>, holds: Holds = {}) => {
  const files = new Map(Object.entries(contents));
  const events: string[] = [];
  let isClosed = false;
  const handleOf = (name: string) => ({
    getFile: async () => {
      if (isClosed) await holds.lookAfterClose;
      events.push('looked');
      return fileSeen(1, files.get(name) ?? '');
    },
    createWritable: async () => {
      let pending = '';
      events.push('opened');
      return {
        write: async (chunk: Chunk) => {
          await holds.write;
          pending += decoded(chunk instanceof Uint8Array ? chunk : chunk.data);
          events.push(`wrote ${pending}`);
        },
        close: async () => {
          files.set(name, pending);
          isClosed = true;
          events.push('closed');
        },
      };
    },
    move: async (_directory: unknown, leaf: string) => {
      files.set(leaf, files.get(name) ?? '');
      events.push('moved');
    },
  });
  const getFileHandle = async (name: string) => {
    events.push('handle asked');
    return handleOf(name);
  };
  const handle = { getFileHandle } as unknown as FileSystemDirectoryHandle;
  return { handle, files, events };
};

// A root whose file is removed, or cannot be read, once it is closed.
const rootLosing = (rejection: unknown): FileSystemDirectoryHandle => {
  let isClosed = false;
  const loseOnceClosed = (): void => {
    if (isClosed) throw rejection;
  };
  const handle = {
    getFile: async () => {
      loseOnceClosed();
      return fileSeen(1, 'one');
    },
    createWritable: async () => ({
      write: async () => undefined,
      close: async () => {
        isClosed = true;
      },
      abort: async () => undefined,
    }),
  };
  return {
    getFileHandle: async () => {
      loseOnceClosed();
      return handle;
    },
    getDirectoryHandle: async () => {
      throw rejectionNamed('NotFoundError');
    },
  } as unknown as FileSystemDirectoryHandle;
};

interface RefusedMember {
  readonly name: string;
  readonly operation: string;
  readonly invoke: (sut: BrowserFileSystem) => Promise<unknown>;
}

const LOCKED_MEMBERS: ReadonlyArray<RefusedMember> = [
  { name: 'read', operation: 'read', invoke: (sut) => sut.read('d/f') },
  { name: 'readSlice', operation: 'readSlice', invoke: (sut) => sut.readSlice('d/f', 0, 1) },
  { name: 'readUtf8', operation: 'readUtf8', invoke: (sut) => sut.readUtf8('d/f') },
  { name: 'rename', operation: 'rename', invoke: (sut) => sut.rename('d/f.lock', 'd/f') },
  {
    name: 'atomicRename',
    operation: 'rename',
    invoke: (sut) => sut.atomicRename('d/f.lock', 'd/f'),
  },
  ...PLAIN_WRITES.map(({ name, invoke }) => ({
    name,
    operation: name,
    invoke: (sut: BrowserFileSystem) => invoke(sut, 'd/f'),
  })),
  { name: 'writeUtf8', operation: 'write', invoke: (sut) => sut.writeUtf8('d/f', 'two') },
  {
    name: 'writeExclusive',
    operation: 'writeExclusive',
    invoke: (sut) => sut.writeExclusive('d/f', encode('two')),
  },
  { name: 'rm', operation: 'rm', invoke: (sut) => sut.rm('d/f') },
  { name: 'rmdir', operation: 'rmdir', invoke: (sut) => sut.rmdir('d/f') },
];

describe('BrowserFileSystem read beside a replacement', () => {
  describe.each(READS)('Given a file, When $name reads it', ({ invoke }) => {
    it('Then it asks one shared lock with the folded name', async () => {
      // Arrange
      const { locks, asked } = lockManager();
      vi.stubGlobal('navigator', { locks });
      const sut = new BrowserFileSystem(rootLooking([fileSeen(1, 'one')]));

      // Act
      await invoke(sut, 3);

      // Assert
      expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'shared' }]);
    });
  });

  describe('Given a file in a directory', () => {
    describe('When it is read', () => {
      it('Then the lock has the name of the file alone', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const parent = rootLooking([fileSeen(1, 'one')]);
        const sut = new BrowserFileSystem({
          getDirectoryHandle: async () => parent,
        } as unknown as FileSystemDirectoryHandle);

        // Act
        await sut.read('d/f');

        // Assert
        expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'shared' }]);
      });
    });
  });

  describe.each(SPELLINGS)('Given the spellings %j and %j of one name', (first, second) => {
    describe('When each is read', () => {
      it('Then both ask for the same lock', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(rootLooking([fileSeen(1, 'one'), fileSeen(1, 'one')]));

        // Act
        await sut.read(first);
        await sut.read(second);

        // Assert
        expect(asked[0]?.name).toMatch(REPLACE_PREFIX);
        expect(asked[1]).toEqual(asked[0]);
      });
    });
  });

  describe.each(MEMBERS)('Given a file and a free target, When %s moves it', (member) => {
    it('Then it asks an exclusive lock for the folded name of the source and of the target', async () => {
      // Arrange
      const { locks, asked } = lockManager();
      vi.stubGlobal('navigator', { locks });
      const sut = new BrowserFileSystem(
        rootWithSource(
          movable(async () => undefined),
          { d: directory({}) },
        ),
      );

      // Act
      await sut[member]('a.lock', 'd/f');

      // Assert
      expect(asked).toEqual([
        { name: 'tsgit:replace:A.LOCK', mode: 'exclusive' },
        { name: REPLACED_NAME, mode: 'exclusive' },
      ]);
    });
  });

  describe('Given a directory at the target', () => {
    describe('When a file is renamed onto it', () => {
      it('Then it is refused without a lock', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const source = movable(async () => undefined);
        const sut = new BrowserFileSystem(rootWithSource(source, { a: directory({}) }));

        // Act
        const result = await sut.rename('a.lock', 'a').catch(errorDataCode);

        // Assert
        expect(result).toBe('PERMISSION_DENIED');
        expect(asked).toEqual([]);
      });
    });
  });

  describe('Given a file whose status is asked', () => {
    describe('When stat answers', () => {
      it('Then it asks no lock', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(rootLooking([fileSeen(1, 'one')]));

        // Act
        const result = await sut.stat('f');

        // Assert
        expect(result.size).toBe(3);
        expect(asked).toEqual([]);
      });
    });
  });

  describe.each(READS)('Given a file whose bytes $name still waits for', ({ invoke }) => {
    describe('When another adapter renames onto it', () => {
      it('Then the move starts once the bytes are back', async () => {
        // Arrange
        const { root, events, release } = rootHolding();
        const reader = new BrowserFileSystem(root);
        const sut = new BrowserFileSystem(root);

        // Act
        const reading = invoke(reader, 3);
        await nextTurn();
        const moving = sut.rename('f.lock', 'f');
        await nextTurn();
        release();
        await Promise.all([reading, moving]);

        // Assert
        expect(events).toEqual(['read starts', 'read ends', 'move starts', 'move ends']);
      });
    });
  });

  describe.each(READS)('Given a rename whose move is in flight', ({ name, invoke }) => {
    describe(`When ${name} reads the target`, () => {
      it('Then it starts once the move has ended', async () => {
        // Arrange
        const { root, events, release } = rootHolding();
        const mover = new BrowserFileSystem(root);
        const sut = new BrowserFileSystem(root);

        // Act
        const moving = mover.rename('f.lock', 'f');
        await nextTurn();
        const reading = invoke(sut, 3);
        await nextTurn();
        release();
        await Promise.all([moving, reading]);

        // Assert
        expect(events).toEqual(['move starts', 'move ends', 'read starts', 'read ends']);
      });
    });
  });

  describe('Given a file whose bytes one read still waits for', () => {
    describe('When it is read again', () => {
      it('Then the second read does not wait for the first', async () => {
        // Arrange
        const { root, events, release } = rootHolding();
        const sut = new BrowserFileSystem(root);

        // Act
        const reading = [sut.read('f'), sut.read('f')];
        await nextTurn();
        release();
        await Promise.all(reading);

        // Assert
        expect(events).toEqual(['read starts', 'read starts', 'read ends', 'read ends']);
      });
    });
  });

  describe.each(PLAIN_WRITES)('Given a file in a directory, When $name writes it', ({ invoke }) => {
    it('Then it asks one exclusive lock with the folded name of the file', async () => {
      // Arrange
      const { locks, asked } = lockManager();
      vi.stubGlobal('navigator', { locks });
      const { root: parent, release } = rootHolding();
      release();
      const sut = new BrowserFileSystem({
        getDirectoryHandle: async () => parent,
      } as unknown as FileSystemDirectoryHandle);

      // Act
      await invoke(sut, 'd/f');

      // Assert
      expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'exclusive' }]);
    });
  });

  describe.each(PLAIN_WRITES)('Given a file whose bytes a read still waits for', (plain) => {
    describe(`When another adapter calls ${plain.name} on it`, () => {
      it('Then the close starts once the bytes are back', async () => {
        // Arrange
        const { root, events, release } = rootHolding();
        const reader = new BrowserFileSystem(root);
        const sut = new BrowserFileSystem(root);

        // Act
        const reading = reader.read('f');
        await nextTurn();
        const writing = plain.invoke(sut, 'f');
        await nextTurn();
        release();
        await Promise.all([reading, writing]);

        // Assert
        expect(events).toEqual(['read starts', 'read ends', 'close starts', 'close ends']);
      });
    });
  });

  describe.each(PLAIN_WRITES)('Given a $name whose close is held back', ({ invoke }) => {
    describe('When the file is read', () => {
      it('Then the read starts once the close has ended', async () => {
        // Arrange
        const { root, events, release } = rootHolding();
        const writer = new BrowserFileSystem(root);
        const sut = new BrowserFileSystem(root);

        // Act
        const writing = invoke(writer, 'f');
        await nextTurn();
        const reading = sut.read('f');
        await nextTurn();
        release();
        await Promise.all([writing, reading]);

        // Assert
        expect(events).toEqual(['close starts', 'close ends', 'read starts', 'read ends']);
      });
    });
  });

  describe.each(LOCK_SPANS)('Given content to write', ({ name, title, invoke, events: order }) => {
    describe(`When ${name} writes it`, () => {
      it(`Then ${title}`, async () => {
        // Arrange
        const { handle, events } = directoryHolding({});
        const { request } = lockManager().locks;
        const locks = {
          request: (lockName: string, run: () => Promise<unknown>) =>
            request(lockName, async () => {
              events.push('lock granted');
              const result = await run();
              events.push('lock released');
              return result;
            }),
        };
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(handle);

        // Act
        await invoke(sut, 'f');

        // Assert
        expect(events).toEqual(order);
      });
    });
  });

  describe.each(PLAIN_WRITES)('Given a $name whose look after its close is held back', (plain) => {
    describe('When the file is read', () => {
      it('Then the read starts once the look has ended', async () => {
        // Arrange
        const { held, release } = holdBack();
        const { handle, events } = directoryHolding({ f: 'old' }, { lookAfterClose: held });
        const writer = new BrowserFileSystem(handle);
        const sut = new BrowserFileSystem(handle);

        // Act
        const writing = plain.invoke(writer, 'f');
        await nextTurn();
        const reading = sut.read('f');
        await nextTurn();
        const whileHeld = [...events];
        release();
        const [result] = await Promise.all([reading, writing]);

        // Assert
        expect(whileHeld.at(-1)).toBe('closed');
        expect(events[whileHeld.length]).toBe('looked');
        expect(decoded(result)).toBe('two');
      });
    });
  });

  describe('Given a write whose bytes are still going out', () => {
    describe('When another adapter renames onto its file', () => {
      it('Then the move starts once the write has closed and looked', async () => {
        // Arrange
        const { held, release } = holdBack();
        const { handle, events } = directoryHolding({ f: 'old', 'f.lock': 'new' }, { write: held });
        const writer = new BrowserFileSystem(handle);
        const sut = new BrowserFileSystem(handle);

        // Act
        const writing = writer.write('f', encode('one'));
        await nextTurn();
        const moving = sut.rename('f.lock', 'f');
        await nextTurn();
        release();
        await Promise.all([writing, moving]);

        // Assert
        const sinceWritten = events.slice(events.indexOf('wrote one'));
        expect(events.indexOf('moved')).toBeGreaterThan(events.indexOf('closed'));
        expect(sinceWritten.slice(0, 3)).toEqual(['wrote one', 'closed', 'looked']);
      });
    });
  });

  describe.each(REPORTING_WRITES)('Given a file removed once $name has closed it', ({ invoke }) => {
    describe('When the write reports its stat', () => {
      it('Then throws FILE_NOT_FOUND for the path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootLosing(rejectionNamed('NotFoundError')));

        // Act
        let caught: unknown;
        try {
          await invoke(sut, 'f');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    });
  });

  describe('Given a file removed once an append has closed it', () => {
    describe('When the append ends', () => {
      it('Then it settles', async () => {
        // Arrange
        const sut = new BrowserFileSystem(rootLosing(rejectionNamed('NotFoundError')));

        // Act
        const result = await sut.append('f', encode('two')).then(() => 'settled');

        // Assert
        expect(result).toBe('settled');
      });
    });
  });

  describe.each(PLAIN_WRITES)('Given a file that cannot be looked at once closed', (plain) => {
    describe(`When ${plain.name} writes it`, () => {
      it('Then the rejection of the look goes out', async () => {
        // Arrange
        const fault = rejectionNamed('NotReadableError');
        const sut = new BrowserFileSystem(rootLosing(fault));

        // Act
        let caught: unknown;
        try {
          await plain.invoke(sut, 'f');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(fault);
      });
    });
  });

  describe('Given a source that reads a file of the same name in another directory', () => {
    describe('When writeStream writes what it gives', () => {
      it('Then the read has its lock before the write asks its own, and the file is copied', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const from = directoryHolding({ a: 'one' });
        const to = directoryHolding({ a: 'old' });
        const sut = new BrowserFileSystem({
          getDirectoryHandle: async (name: string) => (name === 'in' ? from : to).handle,
        } as unknown as FileSystemDirectoryHandle);
        const source = async function* () {
          yield await sut.read('in/a');
        };

        // Act
        const copying = sut.writeStream('out/a', source());
        await nextTurn();

        // Assert
        expect(asked.map(({ mode }) => mode)).toEqual(['shared', 'exclusive']);
        await copying;
        expect(from.files.get('a')).toBe('one');
        expect(to.files.get('a')).toBe('one');
      });
    });
  });

  describe('Given a file of three bytes', () => {
    describe('When two adapters append to it at once', () => {
      it('Then the second one writes after the bytes of the first', async () => {
        // Arrange
        const positions: number[] = [];
        let size = 3;
        const handle = {
          getFile: async () => ({ size }),
          createWritable: async () => ({
            write: async ({ position, data }: { position: number; data: Uint8Array }) => {
              positions.push(position);
              size = position + data.length;
            },
            close: async () => undefined,
          }),
        };
        const root = { getFileHandle: async () => handle } as unknown as FileSystemDirectoryHandle;
        const other = new BrowserFileSystem(root);
        const sut = new BrowserFileSystem(root);

        // Act
        await Promise.all([other.append('f', encode('ab')), sut.append('f', encode('c'))]);

        // Assert
        expect(positions).toEqual([3, 5]);
      });
    });
  });

  describe('Given a path that holds nothing', () => {
    describe('When a file is created there exclusively', () => {
      it('Then it asks one exclusive lock with the folded name of the file', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(growingRoot().root);

        // Act
        await sut.writeExclusive('f', encode('one'));

        // Assert
        expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'exclusive' }]);
      });
    });
  });

  describe.each(READS)(
    'Given a first look that fails to read, When $name meets it',
    ({ invoke }) => {
      it('Then it asks a second lock and gives the second version', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(rootLooking([failing(1), fileSeen(2, 'two')]));

        // Act
        const result = await invoke(sut, 3);

        // Assert
        expect(result).toBe('two');
        expect(asked).toEqual([
          { name: REPLACED_NAME, mode: 'shared' },
          { name: REPLACED_NAME, mode: 'shared' },
        ]);
      });
    },
  );

  describe.each(LOCKED_MEMBERS)(
    'Given a browser without Web Locks, When $name is called',
    ({ operation, invoke }) => {
      it(`Then throws UNSUPPORTED_OPERATION for ${operation} and asks for no handle`, async () => {
        // Arrange
        vi.stubGlobal('navigator', {});
        const root = { getFileHandle: vi.fn(), getDirectoryHandle: vi.fn() };
        const sut = new BrowserFileSystem(root as unknown as FileSystemDirectoryHandle);

        // Act
        let caught: unknown;
        try {
          await invoke(sut);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation,
          reason: 'the browser has no Web Locks',
        });
        expect(root.getFileHandle).not.toHaveBeenCalled();
        expect(root.getDirectoryHandle).not.toHaveBeenCalled();
      });
    },
  );
});

const QUOTA = rejectionNamed('QuotaExceededError');

// Keeps the call `name` waiting until `release`, then lets it end or makes it fail.
const holdAt = (name: string, fault?: unknown) => {
  const { held, release } = holdBack();
  const before = async (call: string): Promise<void> => {
    if (call !== name) return;
    await held;
    if (fault !== undefined) throw fault;
  };
  return { before, release };
};

const textAt = (store: ReturnType<typeof sharedStore>, name: string): string | undefined => {
  const bytes = store.bytesOf(name);
  return bytes === undefined ? undefined : decoded(bytes);
};

interface Arrival {
  readonly name: string;
  /** The call of a handle that puts the file at `f`. */
  readonly lands: string;
  readonly invoke: (sut: BrowserFileSystem) => Promise<unknown>;
}

// Each puts the bytes `two` at `f`.
const ARRIVALS: ReadonlyArray<Arrival> = [
  { name: 'write', lands: 'close f', invoke: (sut) => sut.write('f', encode('two')) },
  { name: 'append', lands: 'close f', invoke: (sut) => sut.append('f', encode('two')) },
  {
    name: 'writeExclusive',
    lands: 'close f',
    invoke: (sut) => sut.writeExclusive('f', encode('two')),
  },
  { name: 'rename', lands: 'move f.lock', invoke: (sut) => sut.rename('f.lock', 'f') },
];

interface Remake {
  readonly name: string;
  readonly invoke: (sut: BrowserFileSystem) => Promise<void>;
}

// Each takes the file `f` away and puts another one there.
const REMAKES: ReadonlyArray<Remake> = [
  {
    name: 'rm then write',
    invoke: async (sut) => {
      await sut.rm('f');
      await sut.write('f', encode('later'));
    },
  },
  {
    name: 'rm then writeExclusive',
    invoke: async (sut) => {
      await sut.rm('f');
      await sut.writeExclusive('f', encode('later'));
    },
  },
  {
    name: 'rename then writeExclusive',
    invoke: async (sut) => {
      await sut.rename('f', 'aside');
      await sut.writeExclusive('f', encode('later'));
    },
  },
];

const TAKES_A_FREE_NAME = ARRIVALS.filter(
  ({ name }) => name === 'rename' || name === 'writeExclusive',
);

interface Crossing {
  readonly first: readonly [string, string];
  readonly second: readonly [string, string];
  /** What each name holds once the second has followed the first. */
  readonly left: Readonly<Record<string, string | undefined>>;
}

// Each renames `a` and `b` to the name of the other. By their own spelling, the names of the last
// pair sort one way for the first call and the other way for the second.
const CROSSINGS: ReadonlyArray<Crossing> = [
  { first: ['a', 'b'], second: ['b', 'a'], left: { a: 'one', b: undefined } },
  { first: ['a', 'B'], second: ['b', 'A'], left: { A: 'two', B: 'one' } },
];

const ONE_NAME: ReadonlyArray<readonly [string, string]> = [
  ['d/f', 'f'],
  ['f', 'F'],
  ['f', 'f'],
];

describe('BrowserFileSystem changes of one name', () => {
  describe.each(ARRIVALS)('Given an exclusive create that is about to fail', (arrival) => {
    describe(`When another adapter calls ${arrival.name} on its path`, () => {
      it('Then that call starts once the failed file is gone, and its file stays', async () => {
        // Arrange
        const store = sharedStore({ 'f.lock': encode('two') });
        const { before, release } = holdAt('write f', QUOTA);
        const creator = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const creating = creator.writeExclusive('f', encode('one'));
        const settling = Promise.allSettled([creating]);
        await nextTurn();
        const arriving = arrival.invoke(sut);
        await nextTurn();
        release();
        const [[created]] = await Promise.all([settling, arriving]);

        // Assert
        expect(created).toEqual({ status: 'rejected', reason: QUOTA });
        expect(textAt(store, 'f')).toBe('two');
        expect(store.calls.indexOf(arrival.lands)).toBeGreaterThan(
          store.calls.indexOf('removeEntry f'),
        );
      });
    });
  });

  describe('Given two exclusive creates of one path, the first on a store that fails', () => {
    describe('When both are called at once', () => {
      it('Then the first is rejected and the second creates the file', async () => {
        // Arrange
        const store = sharedStore();
        const failing = store.page((call) => {
          if (call === 'write f') throw QUOTA;
        });
        const other = new BrowserFileSystem(failing);
        const sut = new BrowserFileSystem(store.page());

        // Act
        const result = await Promise.allSettled([
          other.writeExclusive('f', encode('one')),
          sut.writeExclusive('f', encode('two')),
        ]);

        // Assert
        expect(result).toEqual([
          { status: 'rejected', reason: QUOTA },
          { status: 'fulfilled', value: undefined },
        ]);
        expect(textAt(store, 'f')).toBe('two');
      });
    });
  });

  describe.each(ARRIVALS)('Given a $name that is about to put a file at a path', (arrival) => {
    describe('When another adapter creates that path exclusively', () => {
      it('Then it is refused with FILE_EXISTS and the file stays', async () => {
        // Arrange
        const store = sharedStore({ 'f.lock': encode('two') });
        const { before, release } = holdAt(arrival.lands);
        const other = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const arriving = arrival.invoke(other);
        await nextTurn();
        const creating = Promise.allSettled([sut.writeExclusive('f', encode('one'))]);
        await nextTurn();
        release();
        const [[created]] = await Promise.all([creating, arriving]);

        // Assert
        const { reason } = created as PromiseRejectedResult;
        expect(reason).toBeInstanceOf(TsgitError);
        expect((reason as TsgitError).data).toEqual({ code: 'FILE_EXISTS', path: 'f' });
        expect(textAt(store, 'f')).toBe('two');
      });
    });
  });

  describe('Given an exclusive create that has not closed its file yet', () => {
    describe('When the file is read', () => {
      it('Then the read gives the whole file', async () => {
        // Arrange
        const store = sharedStore();
        const { before, release } = holdAt('close f');
        const creator = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const creating = creator.writeExclusive('f', encode('one'));
        await nextTurn();
        const reading = sut.read('f');
        await nextTurn();
        release();
        const [result] = await Promise.all([reading, creating]);

        // Assert
        expect(decoded(result)).toBe('one');
      });
    });
  });

  describe('Given an exclusive create whose look after its close is held back', () => {
    describe('When the file is read', () => {
      it('Then the read starts once the look has ended', async () => {
        // Arrange
        const store = sharedStore();
        const { before, release } = holdAt('getFile f');
        const creator = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const creating = creator.writeExclusive('f', encode('one'));
        await nextTurn();
        const reading = sut.read('f');
        await nextTurn();
        const whileHeld = [...store.calls];
        release();
        const [result] = await Promise.all([reading, creating]);

        // Assert
        expect(whileHeld.slice(-2)).toEqual(['close f', 'getFile f']);
        expect(decoded(result)).toBe('one');
      });
    });
  });

  describe('Given a file in a directory', () => {
    describe('When it is removed', () => {
      it('Then it asks one exclusive lock with the folded name of the file', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const store = sharedStore({ f: encode('one') });
        const sut = new BrowserFileSystem({
          getDirectoryHandle: async () => store.page(),
        } as unknown as FileSystemDirectoryHandle);

        // Act
        await sut.rm('d/f');

        // Assert
        expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'exclusive' }]);
        expect(store.bytesOf('f')).toBeUndefined();
      });
    });
  });

  describe('Given a file whose bytes a read still waits for', () => {
    describe('When another adapter removes it', () => {
      it('Then it is removed once the bytes are back', async () => {
        // Arrange
        const store = sharedStore({ f: encode('one') });
        const { before, release } = holdAt('arrayBuffer f');
        const reader = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const reading = reader.read('f');
        await nextTurn();
        const removing = sut.rm('f');
        await nextTurn();
        const whileHeld = [...store.calls];
        release();
        const [result] = await Promise.all([reading, removing]);

        // Assert
        expect(whileHeld).not.toContain('removeEntry f');
        expect(decoded(result)).toBe('one');
        expect(store.bytesOf('f')).toBeUndefined();
      });
    });

    describe.each(REMAKES)('When another adapter makes it again by $name', ({ invoke }) => {
      it('Then the read gives the file it looked at', async () => {
        // Arrange
        const store = sharedStore({ f: encode('one') });
        const { before, release } = holdAt('arrayBuffer f');
        const reader = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const reading = reader.read('f');
        await nextTurn();
        const remaking = invoke(sut);
        await nextTurn();
        release();
        const [result] = await Promise.all([reading, remaking]);

        // Assert
        expect(decoded(result)).toBe('one');
        expect(textAt(store, 'f')).toBe('later');
      });
    });
  });

  describe('Given a removal in flight', () => {
    describe('When the file is read', () => {
      it('Then the read starts once the file is gone', async () => {
        // Arrange
        const store = sharedStore({ f: encode('one') });
        const { before, release } = holdAt('removeEntry f');
        const remover = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const removing = remover.rm('f');
        await nextTurn();
        const reading = Promise.allSettled([sut.read('f')]);
        await nextTurn();
        release();
        const [[read]] = await Promise.all([reading, removing]);

        // Assert
        const { reason } = read as PromiseRejectedResult;
        expect(reason).toBeInstanceOf(TsgitError);
        expect((reason as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    });
  });

  describe('Given a file that a stream write in flight holds', () => {
    describe('When another adapter removes it', () => {
      it('Then it is refused with PERMISSION_DENIED and the file is still there', async () => {
        // Arrange
        const store = sharedStore({ f: encode('one') });
        const { held, release } = holdBack();
        const source = async function* () {
          await held;
          yield encode('two');
        };
        const writer = new BrowserFileSystem(store.page());
        const sut = new BrowserFileSystem(store.page());

        // Act
        const writing = writer.writeStream('f', source());
        await nextTurn();
        const [removed] = await Promise.allSettled([sut.rm('f')]);
        const whileHeld = textAt(store, 'f');
        release();
        await writing;

        // Assert
        const { reason } = removed as PromiseRejectedResult;
        expect(reason).toBeInstanceOf(TsgitError);
        expect((reason as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: 'f' });
        expect(whileHeld).toBe('one');
      });
    });
  });

  describe('Given a path that holds nothing', () => {
    describe('When it is removed', () => {
      it('Then throws FILE_NOT_FOUND for the path', async () => {
        // Arrange
        const sut = new BrowserFileSystem(sharedStore().page());

        // Act
        let caught: unknown;
        try {
          await sut.rm('f');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    });
  });

  describe('Given a removal that rejects for a cause the adapter does not know', () => {
    describe('When a file is removed', () => {
      it('Then that rejection goes out', async () => {
        // Arrange
        const rejection = rejectionNamed('NotAllowedError');
        const store = sharedStore({ f: encode('one') });
        const sut = new BrowserFileSystem(
          store.page((call) => {
            if (call === 'removeEntry f') throw rejection;
          }),
        );

        // Act
        let caught: unknown;
        try {
          await sut.rm('f');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(rejection);
      });
    });
  });

  describe('Given an empty directory in a directory', () => {
    describe('When rmdir removes it', () => {
      it('Then it asks one exclusive lock with the folded name of the directory', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const store = sharedStore({}, ['f']);
        const sut = new BrowserFileSystem({
          getDirectoryHandle: async () => store.page(),
        } as unknown as FileSystemDirectoryHandle);

        // Act
        await sut.rmdir('d/f');

        // Assert
        expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'exclusive' }]);
        expect(store.calls).toEqual(['getDirectoryHandle f', 'removeEntry f']);
      });
    });
  });

  describe.each(TAKES_A_FREE_NAME)(
    'Given an rmdir between its check and its removal',
    (arrival) => {
      describe(`When another adapter removes the directory and calls ${arrival.name} on its path`, () => {
        it('Then that call starts once the rmdir has ended, and its file stays', async () => {
          // Arrange
          const store = sharedStore({ 'f.lock': encode('two') }, ['f']);
          const { before, release } = holdAt('removeEntry f');
          const sut = new BrowserFileSystem(store.page(before));
          const other = new BrowserFileSystem(store.page());
          const arrive = async (): Promise<unknown> => {
            const refusal = await other.rmdir('f').catch(errorDataCode);
            await arrival.invoke(other);
            return refusal;
          };

          // Act
          const removing = sut.rmdir('f');
          await nextTurn();
          const arriving = arrive();
          await nextTurn();
          const whileHeld = [...store.calls];
          release();
          const [refusal] = await Promise.all([arriving, removing]);

          // Assert
          expect(textAt(store, 'f')).toBe('two');
          expect(whileHeld).toEqual(['getDirectoryHandle f', 'removeEntry f']);
          expect(refusal).toBe('FILE_NOT_FOUND');
        });
      });
    },
  );

  describe('Given an exclusive create that waits for the rmdir of its path', () => {
    describe('When another rmdir of that path is asked', () => {
      it('Then it is refused with NOT_A_DIRECTORY and the created file stays', async () => {
        // Arrange
        const store = sharedStore({}, ['f']);
        const { before, release } = holdAt('removeEntry f');
        const other = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const removing = other.rmdir('f');
        await nextTurn();
        const creating = sut.writeExclusive('f', encode('two')).catch(errorDataCode);
        const refused = Promise.allSettled([sut.rmdir('f')]);
        await nextTurn();
        release();
        const [[result], refusal] = await Promise.all([refused, creating, removing]);

        // Assert
        const { reason } = result as PromiseRejectedResult;
        expect(reason).toBeInstanceOf(TsgitError);
        expect((reason as TsgitError).data).toEqual({ code: 'NOT_A_DIRECTORY', path: 'f' });
        expect(refusal).toBeUndefined();
        expect(textAt(store, 'f')).toBe('two');
      });
    });
  });

  describe.each(CROSSINGS)('Given the renames $first and $second', ({ first, second, left }) => {
    describe('When one follows the other', () => {
      it('Then both calls ask the two locks in one order', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const store = sharedStore({ a: encode('one'), b: encode('two') });
        const sut = new BrowserFileSystem(store.page());

        // Act
        await sut.rename(...first);
        await sut.rename(...second);

        // Assert
        const both = ['tsgit:replace:A', 'tsgit:replace:B'];
        expect(asked.map(({ name }) => name)).toEqual([...both, ...both]);
      });
    });

    describe('When two adapters call them at once', () => {
      it('Then both calls settle, the second after the first', async () => {
        // Arrange
        const store = sharedStore({ a: encode('one'), b: encode('two') });
        const other = new BrowserFileSystem(store.page());
        const sut = new BrowserFileSystem(store.page());

        // Act
        await Promise.all([other.rename(...first), sut.rename(...second)]);

        // Assert
        const held = Object.keys(left).map((name) => [name, textAt(store, name)]);
        expect(Object.fromEntries(held)).toStrictEqual(left);
      });
    });
  });

  describe.each(ONE_NAME)('Given a source and a target of one folded name', (src, dst) => {
    describe(`When ${src} is renamed to ${dst}`, () => {
      it('Then it asks one lock', async () => {
        // Arrange
        const { locks, asked } = lockManager();
        vi.stubGlobal('navigator', { locks });
        const root = sharedStore({ f: encode('one') }).page();
        const sut = new BrowserFileSystem(
          Object.assign(root, { getDirectoryHandle: async () => root }),
        );

        // Act
        await sut.rename(src, dst);

        // Assert
        expect(asked).toEqual([{ name: REPLACED_NAME, mode: 'exclusive' }]);
      });
    });
  });

  describe('Given an append in flight on a file', () => {
    describe('When another adapter renames that file', () => {
      it('Then it is moved once the append has ended', async () => {
        // Arrange
        const store = sharedStore({ a: encode('one ') });
        const { before, release } = holdAt('close a');
        const writer = new BrowserFileSystem(store.page(before));
        const sut = new BrowserFileSystem(store.page());

        // Act
        const writing = writer.append('a', encode('two'));
        await nextTurn();
        const moving = sut.rename('a', 'b');
        await nextTurn();
        release();
        await Promise.all([writing, moving]);

        // Assert
        expect(textAt(store, 'b')).toBe('one two');
        expect(store.bytesOf('a')).toBeUndefined();
      });
    });
  });

  describe('Given a stream write in flight on a file', () => {
    describe('When another adapter renames that file to a free name', () => {
      it('Then it is refused with PERMISSION_DENIED on the source', async () => {
        // Arrange
        const store = sharedStore();
        const { held, release } = holdBack();
        const source = async function* () {
          await held;
          yield encode('one');
        };
        const writer = new BrowserFileSystem(store.page());
        const sut = new BrowserFileSystem(store.page());

        // Act
        const writing = writer.writeStream('a', source());
        await nextTurn();
        const [moved] = await Promise.allSettled([sut.rename('a', 'b')]);
        release();
        await writing;

        // Assert
        const { reason } = moved as PromiseRejectedResult;
        expect(reason).toBeInstanceOf(TsgitError);
        expect((reason as TsgitError).data).toMatchObject({ code: 'PERMISSION_DENIED', path: 'a' });
        expect(textAt(store, 'a')).toBe('one');
      });
    });
  });
});

describe('BrowserFileSystem stat of a written file', () => {
  // Locks that run `next` as soon as a turn has ended, before its caller hears of it.
  const locksFollowedBy = (next: () => void) => ({
    request: async (_name: string, run: () => Promise<unknown>) => {
      const result = await run();
      next();
      return result;
    },
  });

  describe.each(REPORTING_WRITES)('Given another writer that is next', ({ name, invoke }) => {
    describe(`When ${name} writes the file`, () => {
      it('Then its stat is that of the version it wrote', async () => {
        // Arrange
        const store = sharedStore({ f: encode('old') });
        const locks = locksFollowedBy(() => store.put('f', encode('later')));
        vi.stubGlobal('navigator', { locks });
        const sut = new BrowserFileSystem(store.page());

        // Act
        const result = await invoke(sut, 'f');

        // Assert
        expect(result).toMatchObject({ size: 3, mtimeMs: 2, ctimeMs: 2, isFile: true });
        expect(textAt(store, 'f')).toBe('later');
      });
    });
  });

  describe('Given a file removed under the look, which one engine then gives as empty', () => {
    describe('When write reports its stat', () => {
      it('Then throws FILE_NOT_FOUND for the path', async () => {
        // Arrange
        const store = sharedStore();
        const removed = store.page();
        vi.stubGlobal('navigator', {
          locks: locksFollowedBy(() => void removed.removeEntry('f')),
        });
        const sut = new BrowserFileSystem(store.page());

        // Act
        let caught: unknown;
        try {
          await sut.write('f', new Uint8Array());
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({ code: 'FILE_NOT_FOUND', path: 'f' });
      });
    });
  });
});

interface FailingWrite extends PlainWrite {
  /** What the store refuses; a source fails by itself. */
  readonly step: string;
}

const failingStream = async function* () {
  yield encode('two');
  throw QUOTA;
};

const FAILING_WRITES: ReadonlyArray<FailingWrite> = [
  ...PLAIN_WRITES.flatMap((plain) => ['write f', 'close f'].map((step) => ({ ...plain, step }))),
  {
    name: 'writeStream',
    step: 'its source',
    invoke: (sut, path) => sut.writeStream(path, failingStream()),
  },
];

const LOCKED_WRITES = PLAIN_WRITES.filter(({ name }) => name !== 'writeStream');

describe('BrowserFileSystem write that fails', () => {
  describe.each(FAILING_WRITES)('Given a $name that fails at $step', ({ step, invoke }) => {
    describe('When the file is renamed right after', () => {
      it('Then the rejection went out as it was and the file is moved as it was', async () => {
        // Arrange
        const store = sharedStore({ f: encode('old') });
        const page = store.page((call) => {
          if (call === step) throw QUOTA;
        });
        const sut = new BrowserFileSystem(page);
        const other = new BrowserFileSystem(store.page());

        // Act
        let caught: unknown;
        try {
          await invoke(sut, 'f');
        } catch (err) {
          caught = err;
        }
        await other.rename('f', 'g');

        // Assert
        expect(caught).toBe(QUOTA);
        expect(store.calls.filter((call) => call === 'abort f')).toHaveLength(1);
        expect(textAt(store, 'g')).toBe('old');
      });
    });
  });

  describe.each(PLAIN_WRITES)('Given a writable that does not abort', ({ name, invoke }) => {
    describe(`When ${name} fails`, () => {
      it('Then an AggregateError carries the rejection, then the one of the abort', async () => {
        // Arrange
        const abort = rejectionNamed('InvalidStateError');
        const faults = new Map<string, unknown>([
          ['write f', QUOTA],
          ['abort f', abort],
        ]);
        const page = sharedStore({ f: encode('old') }).page((call) => {
          if (faults.has(call)) throw faults.get(call);
        });
        const sut = new BrowserFileSystem(page);

        // Act
        let caught: unknown;
        try {
          await invoke(sut, 'f');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(AggregateError);
        expect((caught as AggregateError).errors).toEqual([QUOTA, abort]);
        expect((caught as AggregateError).message).toBe(
          'f could not be written, and its writable could not be aborted',
        );
      });
    });
  });

  describe.each(LOCKED_WRITES)('Given a failed $name whose abort is held back', ({ invoke }) => {
    describe('When the file is read', () => {
      it('Then the read starts once the abort has ended', async () => {
        // Arrange
        const store = sharedStore({ f: encode('old') });
        const { before, release } = holdAt('abort f');
        const page = store.page((call) => {
          if (call === 'write f') throw QUOTA;
          return before(call);
        });
        const writer = new BrowserFileSystem(page);
        const sut = new BrowserFileSystem(store.page());

        // Act
        const writing = Promise.allSettled([invoke(writer, 'f')]);
        await nextTurn();
        const reading = sut.read('f');
        await nextTurn();
        const whileHeld = [...store.calls];
        release();
        const [result] = await Promise.all([reading, writing]);

        // Assert
        expect(whileHeld.at(-1)).toBe('abort f');
        expect(decoded(result)).toBe('old');
      });
    });
  });

  describe('Given a stream write whose close failed and whose abort is held back', () => {
    describe('When the file is read', () => {
      it('Then the read does not wait for the abort', async () => {
        // Arrange
        const store = sharedStore({ f: encode('old') });
        const { before, release } = holdAt('abort f');
        const page = store.page((call) => {
          if (call === 'close f') throw QUOTA;
          return before(call);
        });
        const writer = new BrowserFileSystem(page);
        const sut = new BrowserFileSystem(store.page());

        // Act
        const writing = Promise.allSettled([writer.writeStream('f', streamOf(encode('two')))]);
        await nextTurn();
        const result = await sut.read('f');
        const whileHeld = [...store.calls];
        release();
        await writing;

        // Assert
        expect(whileHeld).toContain('abort f');
        expect(decoded(result)).toBe('old');
      });
    });
  });
});

// Each shares a longer buffer, which one engine writes whole.
const VIEWS = [
  { shape: 'the middle', view: () => new Uint8Array([1, 2, 3, 4, 5, 6]).subarray(2, 4) },
  { shape: 'the head', view: () => new Uint8Array([3, 4, 5, 6]).subarray(0, 2) },
  { shape: 'the tail', view: () => new Uint8Array([1, 2, 3, 4]).subarray(2) },
  // Its `slice` gives another view of the same buffer.
  { shape: 'a Buffer on the middle', view: () => Buffer.from([1, 2, 3, 4, 5]).subarray(2, 4) },
];

describe('BrowserFileSystem bytes handed to a writable', () => {
  describe.each(CHUNK_WRITERS)('Given bytes for $name', ({ invoke }) => {
    describe.each(VIEWS)('When they are $shape of a longer buffer', ({ view }) => {
      it('Then the writable is handed those bytes alone, in a buffer of their own', async () => {
        // Arrange
        const { root, handed } = chunkRecorder();
        const sut = new BrowserFileSystem(root);

        // Act
        await invoke(sut, view());

        // Assert
        expect(handed.map((chunk) => [...new Uint8Array(chunk.buffer)])).toEqual([[3, 4]]);
      });
    });

    describe('When they fill their buffer', () => {
      it('Then the writable is handed the very same object', async () => {
        // Arrange
        const { root, handed } = chunkRecorder();
        const sut = new BrowserFileSystem(root);
        const data = new Uint8Array([3, 4]);

        // Act
        await invoke(sut, data);

        // Assert
        expect(handed).toHaveLength(1);
        expect(handed[0]).toBe(data);
      });
    });
  });
});
