import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  isAbsent,
  isPathTooLong,
  isPermissionDenied,
  lstatIfPresent,
  lstatIfReachable,
  readEscapedUtf8,
  readEscapedUtf8IfPresent,
  readUtf8IfPresent,
  removeIfPresent,
} from '../../../../../src/application/primitives/internal/fs-probes.js';
import {
  fileNotFound,
  notADirectory,
  pathTooLong,
  permissionDenied,
  type TsgitError,
} from '../../../../../src/domain/error.js';
import type { FileSystem } from '../../../../../src/ports/file-system.js';

const withFsOverride = (fs: FileSystem, overrides: Partial<FileSystem>): FileSystem => ({
  ...fs,
  ...overrides,
});

/** Drops the two optional probes entirely — the shape an adapter that omits them has. */
const withoutProbes = (fs: FileSystem): FileSystem => {
  const { tryLstat: _tryLstat, tryReadUtf8: _tryReadUtf8, ...rest } = fs;
  return rest;
};

/** Drops the cause-blind probe only — the shape an adapter with `tryLstat` alone has. */
const withoutReachProbe = (fs: FileSystem): FileSystem => {
  const { lstatIfReachable: _lstatIfReachable, ...rest } = fs;
  return rest;
};

const unreachableTwin = (): never => {
  throw new Error('the throwing twin must not be called when the optional probe is present');
};

describe('lstatIfPresent', () => {
  describe('Given a file system that provides tryLstat', () => {
    describe('When the path is present', () => {
      it('Then it resolves through tryLstat and the throwing lstat twin is not called', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.writeUtf8('/repo/present.txt', 'hi');
        const expected = await base.fs.lstat('/repo/present.txt');
        const fs = withFsOverride(base.fs, { lstat: unreachableTwin });
        const sut = lstatIfPresent;

        // Act
        const result = await sut(fs, '/repo/present.txt');

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });

  describe('Given a file system without tryLstat', () => {
    describe('When the throwing twin refuses FILE_NOT_FOUND', () => {
      it('Then it resolves undefined', async () => {
        // Arrange
        const base = createMemoryContext();
        const fs = withoutProbes(base.fs);
        const sut = lstatIfPresent;

        // Act
        const result = await sut(fs, '/repo/absent.txt');

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When the throwing twin refuses NOT_A_DIRECTORY', () => {
      it('Then it rethrows the refusal', async () => {
        // Arrange
        const base = createMemoryContext();
        const fs = withFsOverride(withoutProbes(base.fs), {
          lstat: async () => {
            throw notADirectory('/repo/blocked.txt');
          },
        });
        const sut = lstatIfPresent;

        // Act & Assert
        let caught: unknown;
        try {
          await sut(fs, '/repo/blocked.txt');
          expect.unreachable();
        } catch (error) {
          caught = error;
        }
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
      });
    });

    describe('When the throwing twin rejects with a foreign-module-graph FILE_NOT_FOUND shape', () => {
      it('Then it folds to undefined too', async () => {
        // Arrange
        const base = createMemoryContext();
        const foreignError = { data: { code: 'FILE_NOT_FOUND' } };
        const fs = withFsOverride(withoutProbes(base.fs), {
          lstat: async () => {
            throw foreignError;
          },
        });
        const sut = lstatIfPresent;

        // Act
        const result = await sut(fs, '/repo/absent.txt');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('lstatIfReachable', () => {
  describe('Given a file system that provides lstatIfReachable', () => {
    describe('When the path is present', () => {
      it('Then it resolves through lstatIfReachable and neither lstat twin is called', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.writeUtf8('/repo/present.txt', 'hi');
        const expected = await base.fs.lstat('/repo/present.txt');
        const fs = withFsOverride(base.fs, { lstat: unreachableTwin, tryLstat: unreachableTwin });
        const sut = lstatIfReachable;

        // Act
        const result = await sut(fs, '/repo/present.txt');

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });

  describe.each([
    { shape: 'with tryLstat only', strip: withoutReachProbe },
    {
      shape: 'without any lstat probe',
      strip: (fs: FileSystem) => withoutProbes(withoutReachProbe(fs)),
    },
  ])('Given a file system $shape', ({ strip }) => {
    describe.each([
      { miss: 'no entry', path: '/repo/absent.txt' },
      { miss: 'a regular file in the path', path: '/repo/file.txt/x' },
    ])('When the path holds $miss', ({ path }) => {
      it('Then it resolves undefined', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.writeUtf8('/repo/file.txt', 'hi');
        const fs = strip(base.fs);
        const sut = lstatIfReachable;

        // Act
        const result = await sut(fs, path);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a file system with tryLstat only, whose probe refuses PERMISSION_DENIED', () => {
    describe('When the path is probed', () => {
      it('Then it rethrows the refusal', async () => {
        // Arrange
        const base = createMemoryContext();
        const refusal = permissionDenied('/repo/x');
        const fs = withFsOverride(withoutReachProbe(base.fs), {
          tryLstat: async () => Promise.reject(refusal),
        });
        const sut = lstatIfReachable;

        // Act
        const result = await sut(fs, '/repo/x').catch((error: unknown) => error);

        // Assert
        expect(result).toBe(refusal);
      });
    });
  });
});

describe('readUtf8IfPresent', () => {
  describe('Given a file system that provides tryReadUtf8', () => {
    describe('When the path is present', () => {
      it('Then it resolves through tryReadUtf8 and the throwing readUtf8 twin is not called', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.writeUtf8('/repo/present.txt', 'hello');
        const fs = withFsOverride(base.fs, { readUtf8: unreachableTwin });
        const sut = readUtf8IfPresent;

        // Act
        const result = await sut(fs, '/repo/present.txt');

        // Assert
        expect(result).toBe('hello');
      });
    });
  });

  describe('Given a file system without tryReadUtf8', () => {
    describe('When the throwing twin refuses FILE_NOT_FOUND', () => {
      it('Then it resolves undefined', async () => {
        // Arrange
        const base = createMemoryContext();
        const fs = withoutProbes(base.fs);
        const sut = readUtf8IfPresent;

        // Act
        const result = await sut(fs, '/repo/absent.txt');

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When the throwing twin refuses NOT_A_DIRECTORY', () => {
      it('Then it rethrows the refusal', async () => {
        // Arrange
        const base = createMemoryContext();
        const fs = withFsOverride(withoutProbes(base.fs), {
          readUtf8: async () => {
            throw notADirectory('/repo/blocked.txt');
          },
        });
        const sut = readUtf8IfPresent;

        // Act & Assert
        let caught: unknown;
        try {
          await sut(fs, '/repo/blocked.txt');
          expect.unreachable();
        } catch (error) {
          caught = error;
        }
        expect((caught as TsgitError).data.code).toBe('NOT_A_DIRECTORY');
      });
    });

    describe('When the throwing twin rejects with a foreign-module-graph FILE_NOT_FOUND shape', () => {
      it('Then it folds to undefined too', async () => {
        // Arrange
        const base = createMemoryContext();
        const foreignError = { data: { code: 'FILE_NOT_FOUND' } };
        const fs = withFsOverride(withoutProbes(base.fs), {
          readUtf8: async () => {
            throw foreignError;
          },
        });
        const sut = readUtf8IfPresent;

        // Act
        const result = await sut(fs, '/repo/absent.txt');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('readEscapedUtf8', () => {
  describe('Given a file holding a byte outside UTF-8', () => {
    describe('When it is read', () => {
      it('Then the byte comes back as its escape', async () => {
        // Arrange
        const { fs } = createMemoryContext();
        await fs.write('/repo/raw.txt', Uint8Array.of(0x61, 0xe9));
        const sut = readEscapedUtf8;

        // Act
        const result = await sut(fs, '/repo/raw.txt');

        // Assert
        expect(result).toBe('a\uDCE9');
      });
    });
  });

  describe('Given a file of valid text', () => {
    describe('When it is read', () => {
      it('Then it is read once as text and never as bytes', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.writeUtf8('/repo/valid.txt', 'caf\u00e9');
        const reads: string[] = [];
        const fs = withFsOverride(base.fs, {
          readUtf8: (path) => {
            reads.push('readUtf8');
            return base.fs.readUtf8(path);
          },
          read: (path) => {
            reads.push('read');
            return base.fs.read(path);
          },
        });
        const sut = readEscapedUtf8;

        // Act
        const result = await sut(fs, '/repo/valid.txt');

        // Assert
        expect(result).toBe('caf\u00e9');
        expect(reads).toEqual(['readUtf8']);
      });
    });
  });

  describe('Given a file that really holds the replacement character', () => {
    describe('When it is read', () => {
      it('Then the replacement character comes back', async () => {
        // Arrange
        const { fs } = createMemoryContext();
        await fs.write('/repo/replaced.txt', Uint8Array.of(0x61, 0xef, 0xbf, 0xbd));
        const sut = readEscapedUtf8;

        // Act
        const result = await sut(fs, '/repo/replaced.txt');

        // Assert
        expect(result).toBe('a\uFFFD');
      });
    });
  });

  describe('Given a text read that is refused', () => {
    describe('When the file is read', () => {
      it('Then the refusal propagates as the same object', async () => {
        // Arrange
        const base = createMemoryContext();
        const refusal = permissionDenied('/repo/locked.txt');
        const fs = withFsOverride(base.fs, { readUtf8: () => Promise.reject(refusal) });
        const sut = readEscapedUtf8;

        // Act
        const result = await sut(fs, '/repo/locked.txt').catch((error: unknown) => error);

        // Assert
        expect(result).toBe(refusal);
      });
    });
  });
});

describe('isAbsent', () => {
  describe.each([
    { refusal: 'FILE_NOT_FOUND', error: fileNotFound('/repo/x'), expected: true },
    { refusal: 'NOT_A_DIRECTORY', error: notADirectory('/repo/x'), expected: true },
    { refusal: 'PERMISSION_DENIED', error: permissionDenied('/repo/x'), expected: false },
    { refusal: 'no code', error: new Error('boom'), expected: false },
  ])('Given a refusal carrying $refusal', ({ error, expected }) => {
    describe('When classified', () => {
      it(`Then it is ${expected ? 'absent' : 'not absent'}`, () => {
        // Arrange
        const sut = isAbsent;

        // Act
        const result = sut(error);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('removeIfPresent', () => {
  describe('Given a present file', () => {
    describe('When removed', () => {
      it('Then the file is gone', async () => {
        // Arrange
        const { fs } = createMemoryContext();
        await fs.writeUtf8('/repo/present.txt', 'hi');
        const sut = removeIfPresent;

        // Act
        await sut(fs, '/repo/present.txt');

        // Assert
        expect(await fs.exists('/repo/present.txt')).toBe(false);
      });
    });
  });

  describe('Given an absent file', () => {
    describe('When removed', () => {
      it('Then it resolves without a refusal', async () => {
        // Arrange
        const { fs } = createMemoryContext();
        const sut = removeIfPresent;

        // Act
        const result = sut(fs, '/repo/absent.txt');

        // Assert
        await expect(result).resolves.toBeUndefined();
      });
    });
  });

  describe('Given an rm refused for another reason', () => {
    describe('When removed', () => {
      it('Then the refusal propagates', async () => {
        // Arrange
        const base = createMemoryContext();
        const denied = permissionDenied('/repo/locked.txt');
        const fs = withFsOverride(base.fs, { rm: () => Promise.reject(denied) });
        const sut = removeIfPresent;

        // Act
        const result = sut(fs, '/repo/locked.txt');

        // Assert
        await expect(result).rejects.toBe(denied);
      });
    });
  });
});

describe('isPathTooLong', () => {
  describe.each([
    { refusal: 'PATH_TOO_LONG', error: pathTooLong('/repo/x'), expected: true },
    { refusal: 'FILE_NOT_FOUND', error: fileNotFound('/repo/x'), expected: false },
    { refusal: 'no code', error: new Error('PATH_TOO_LONG'), expected: false },
  ])('Given a refusal carrying $refusal', ({ error, expected }) => {
    describe('When classified', () => {
      it(`Then it is ${expected ? 'a name-too-long fault' : 'not a name-too-long fault'}`, () => {
        // Arrange
        const sut = isPathTooLong;

        // Act
        const result = sut(error);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('isPermissionDenied', () => {
  describe.each([
    { refusal: 'PERMISSION_DENIED', error: permissionDenied('/repo/x'), expected: true },
    { refusal: 'FILE_NOT_FOUND', error: fileNotFound('/repo/x'), expected: false },
    { refusal: 'no code', error: new Error('PERMISSION_DENIED'), expected: false },
  ])('Given a refusal carrying $refusal', ({ error, expected }) => {
    describe('When classified', () => {
      it(`Then it is ${expected ? 'a denied permission' : 'not a denied permission'}`, () => {
        // Arrange
        const sut = isPermissionDenied;

        // Act
        const result = sut(error);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

const MARKED_BYTES = Uint8Array.of(0xef, 0xbb, 0xbf, 0x61, 0xe9);

describe('Given a marked file holding a byte that is not UTF-8', () => {
  describe('When it is read from a file system whose text read drops the byte order mark', () => {
    it('Then the mark is dropped', async () => {
      // Arrange
      const { fs } = createMemoryContext();
      await fs.write('/repo/marked.txt', MARKED_BYTES);
      const sut = readEscapedUtf8;

      // Act
      const result = await sut(fs, '/repo/marked.txt');

      // Assert
      expect(result).toBe('a\uDCE9');
    });
  });

  describe('When it is read from a file system whose text read keeps the byte order mark', () => {
    it('Then the mark is kept', async () => {
      // Arrange
      const base = createMemoryContext();
      await base.fs.write('/repo/marked.txt', MARKED_BYTES);
      const fs = withFsOverride(base.fs, { readUtf8: async () => '\uFEFFa\uFFFD' });
      const sut = readEscapedUtf8;

      // Act
      const result = await sut(fs, '/repo/marked.txt');

      // Assert
      expect(result).toBe('\uFEFFa\uDCE9');
    });
  });
});

describe('readEscapedUtf8IfPresent', () => {
  describe('Given a file holding a byte that is not UTF-8', () => {
    describe('When it is read', () => {
      it('Then the byte comes back as its escape', async () => {
        // Arrange
        const { fs } = createMemoryContext();
        await fs.write('/repo/raw.txt', Uint8Array.of(0x61, 0xe9));
        const sut = readEscapedUtf8IfPresent;

        // Act
        const result = await sut(fs, '/repo/raw.txt');

        // Assert
        expect(result).toBe('a\uDCE9');
      });
    });
  });

  describe('Given no file', () => {
    describe('When it is read', () => {
      it('Then it is absent', async () => {
        // Arrange
        const { fs } = createMemoryContext();
        const sut = readEscapedUtf8IfPresent;

        // Act
        const result = await sut(fs, '/repo/none.txt');

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});
