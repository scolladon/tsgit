import * as nodePath from 'node:path';
import * as nodeWin32Path from 'node:path/win32';
import { describe, expect, it } from 'vitest';

import {
  bunPolicy,
  escapeKeepingSource,
  narrowSep,
  nativePolicy,
  normalizeForCompareWithCapabilities,
  posixPolicy,
  rootOfForSyntax,
  selectNativePolicy,
  utf8NamesPolicy,
  windowsPolicy,
} from '../../../../src/adapters/node/path-policy.js';
import type { TsgitError } from '../../../../src/domain/index.js';
import { wellFormed } from '../../../../src/domain/objects/encoding.js';

describe('selectNativePolicy', () => {
  describe('Given a platform', () => {
    describe('When selectNativePolicy is called', () => {
      it.each([
        {
          platform: 'win32' as const,
          expected: windowsPolicy,
          label: '"win32" returns windowsPolicy',
        },
        {
          platform: 'darwin' as const,
          expected: utf8NamesPolicy,
          label: '"darwin" returns utf8NamesPolicy',
        },
        { platform: 'linux' as const, expected: posixPolicy, label: '"linux" returns posixPolicy' },
        {
          // `freebsd` is a valid `NodeJS.Platform` member, so no cast is needed. This row
          // guards the fallback against a mutant that
          // would make it answer another policy.
          platform: 'freebsd' as const,
          expected: posixPolicy,
          label: 'any other platform falls back to posixPolicy',
        },
      ])('Then $label', ({ platform, expected }) => {
        // Arrange & Act
        const result = selectNativePolicy(platform, {});

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given Deno, whose node:fs decodes a path given as bytes', () => {
    describe('When selectNativePolicy is called', () => {
      it.each([
        { platform: 'win32' as const, expected: windowsPolicy, name: 'windowsPolicy' },
        { platform: 'darwin' as const, expected: utf8NamesPolicy, name: 'utf8NamesPolicy' },
        { platform: 'linux' as const, expected: utf8NamesPolicy, name: 'utf8NamesPolicy' },
      ])('Then $platform gets $name', ({ platform, expected }) => {
        // Arrange
        const sut = selectNativePolicy;

        // Act
        const result = sut(platform, { deno: '2.9.9' });

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('Given Bun, whose node:path loses an escape', () => {
  describe('When selectNativePolicy is called', () => {
    it.each([
      { platform: 'linux' as const, expected: bunPolicy, name: 'bunPolicy' },
      { platform: 'darwin' as const, expected: utf8NamesPolicy, name: 'utf8NamesPolicy' },
      { platform: 'win32' as const, expected: windowsPolicy, name: 'windowsPolicy' },
    ])('Then $platform gets $name', ({ platform, expected }) => {
      // Arrange
      const sut = selectNativePolicy;

      // Act
      const result = sut(platform, { bun: '1.5.0' });

      // Assert
      expect(result).toBe(expected);
    });
  });
});

describe('escapeKeepingSource', () => {
  const losing =
    (operation: (...paths: string[]) => string) =>
    (...paths: string[]): string =>
      operation(...paths.map(wellFormed));
  const LOSING_SOURCE = {
    sep: nodePath.posix.sep,
    isAbsolute: nodePath.posix.isAbsolute,
    resolve: losing(nodePath.posix.resolve),
    join: losing(nodePath.posix.join),
    dirname: losing(nodePath.posix.dirname),
    basename: losing(nodePath.posix.basename),
  };

  describe('Given a node:path that spells a lone surrogate U+FFFD', () => {
    describe('When a path holds escapes', () => {
      it.each([
        { name: 'resolve', paths: ['/r/x', '../d\uDCE9', 'f'], expected: '/r/d\uDCE9/f' },
        {
          name: 'join',
          paths: ['/r\uDCC3\uDCE9', '\uDC80\uDCFF'],
          expected: '/r\uDCC3\uDCE9/\uDC80\uDCFF',
        },
        { name: 'dirname', paths: ['/r/d\uDCE9/f'], expected: '/r/d\uDCE9' },
        { name: 'basename', paths: ['/r/\u{1F4E9}\uDCE9'], expected: '\u{1F4E9}\uDCE9' },
      ] as const)('Then $name keeps them', ({ name, paths, expected }) => {
        // Arrange
        const sut: (...given: string[]) => string = escapeKeepingSource(LOSING_SOURCE)[name];

        // Act
        const result = sut(...paths);

        // Assert
        expect(result).toBe(expected);
      });
    });

    describe('When a path holds no escape', () => {
      it('Then a character of the private range is kept', () => {
        // Arrange
        const sut = escapeKeepingSource(LOSING_SOURCE);

        // Act
        const result = sut.join('/r', '\uDBFF\uDCE9');

        // Assert
        expect(result).toBe('/r/\uDBFF\uDCE9');
      });
    });

    describe('When an escape stands beside a character that would read as one', () => {
      it('Then the path is refused', () => {
        // Arrange
        const sut = escapeKeepingSource(LOSING_SOURCE);

        // Act
        let caught: unknown;
        try {
          sut.join('/d\uDCE9', '\uDBFF\uDCE9');
          expect.unreachable();
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toStrictEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'filesystem',
          reason: 'the path holds a character that stands for a byte',
        });
      });
    });

    describe('When what no escape can change is read', () => {
      it('Then it is the one of the source', () => {
        // Arrange
        const sut = escapeKeepingSource(LOSING_SOURCE);

        // Act
        const result = { sep: sut.sep, isAbsolute: sut.isAbsolute };

        // Assert
        expect(result).toStrictEqual({ sep: '/', isAbsolute: nodePath.posix.isAbsolute });
      });
    });
  });

  describe('Given bunPolicy', () => {
    describe('When its capabilities are compared with those of posixPolicy', () => {
      it('Then they are the same', () => {
        // Arrange
        const flagsOf = (policy: object) =>
          Object.entries(policy).filter(([, value]) => typeof value !== 'function');
        const sut = bunPolicy;

        // Act
        const result = flagsOf(sut);

        // Assert
        expect(result).toStrictEqual(flagsOf(posixPolicy));
        expect(sut.join('/r', 'd\uDCE9')).toBe('/r/d\uDCE9');
      });
    });
  });
});

describe('narrowSep', () => {
  describe('Given the POSIX separator', () => {
    describe('When narrowed', () => {
      it('Then returns it unchanged', () => {
        // Arrange
        const separator = '/';

        // Act
        const result = narrowSep(separator);

        // Assert
        expect(result).toBe('/');
      });
    });
  });

  describe('Given the Windows separator', () => {
    describe('When narrowed', () => {
      it('Then returns it unchanged', () => {
        // Arrange
        const separator = '\\';

        // Act
        const result = narrowSep(separator);

        // Assert
        expect(result).toBe('\\');
      });
    });
  });

  describe('Given an unsupported separator', () => {
    describe('When narrowed', () => {
      it('Then throws with the offending value quoted', () => {
        // Arrange & Act
        let caught: unknown;
        try {
          narrowSep(':');
        } catch (err) {
          caught = err;
        }

        // Assert — the throw arm must fire for any non-`/`-non-`\\` input.
        // Pins the guard against StringLiteral / ConditionalExpression mutants
        // that would weaken or remove either side of the test.
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe('PathPolicy: unsupported separator ":"');
      });
    });
  });

  describe('Given the empty string', () => {
    describe('When narrowed', () => {
      it('Then throws (defensive against a future API regression)', () => {
        // Arrange & Act
        let caught: unknown;
        try {
          narrowSep('');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe('PathPolicy: unsupported separator ""');
      });
    });
  });
});

describe('nativePolicy', () => {
  describe('Given the host platform', () => {
    describe('When nativePolicy is inspected', () => {
      it('Then it matches selectNativePolicy for this process', () => {
        // Arrange & Act
        const result = nativePolicy;

        // Assert
        expect(result).toBe(selectNativePolicy(process.platform, process.versions));
      });
    });
  });
});

describe('posixPolicy', () => {
  describe('Given posix policy', () => {
    describe('When sep is read', () => {
      it('Then it is forward slash', () => {
        // Arrange & Act
        const result = posixPolicy.sep;

        // Assert
        expect(result).toBe('/');
      });
    });
    describe('When caseInsensitive is read', () => {
      it('Then it is false', () => {
        // Arrange & Act
        const result = posixPolicy.caseInsensitive;

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given mixed-case input', () => {
    describe('When normalizeForCompare runs', () => {
      it('Then identity is returned', () => {
        // Arrange
        const input = '/Users/Foo';

        // Act
        const result = posixPolicy.normalizeForCompare(input);

        // Assert
        expect(result).toBe(input);
      });
    });
  });

  describe('Given an input shaped like a Windows extended-length path', () => {
    describe('When normalizeForCompare runs', () => {
      it('Then it is returned verbatim (POSIX never strips)', () => {
        // Arrange
        const input = '\\\\?\\C:\\X';

        // Act
        const result = posixPolicy.normalizeForCompare(input);

        // Assert — Pins the `caseInsensitive` guard: a ConditionalExpression mutant that
        // routed POSIX through the strip would mangle this otherwise-opaque input.
        expect(result).toBe(input);
      });
    });
  });

  describe('Given an absolute POSIX path', () => {
    describe('When rootOf is called', () => {
      it('Then returns "/"', () => {
        // Arrange
        const path = '/foo/bar';

        // Act
        const result = posixPolicy.rootOf(path);

        // Assert
        expect(result).toBe('/');
      });
    });
  });

  describe('Given a relative POSIX path', () => {
    describe('When rootOf is called', () => {
      it('Then returns the empty string', () => {
        // Arrange
        const path = 'foo/bar';

        // Act
        const result = posixPolicy.rootOf(path);

        // Assert
        expect(result).toBe('');
      });
    });
  });
});

describe('windowsPolicy', () => {
  describe('Given windows policy', () => {
    describe('When sep is read', () => {
      it('Then it is backslash', () => {
        // Arrange & Act
        const result = windowsPolicy.sep;

        // Assert
        expect(result).toBe('\\');
      });
    });
    describe('When caseInsensitive is read', () => {
      it('Then it is true', () => {
        // Arrange & Act
        const result = windowsPolicy.caseInsensitive;

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a Windows path shape', () => {
    describe('When normalizeForCompare runs', () => {
      it.each([
        {
          input: 'C:\\Users\\Foo',
          expected: 'c:\\users\\foo',
          label: 'mixed-case input is lowercased',
        },
        {
          // Guards the `return p` fall-through arm of stripWinExtendedPrefix.
          input: 'D:\\proj\\src',
          expected: 'd:\\proj\\src',
          label: 'a drive path with no extended-length prefix has no characters stripped',
        },
        {
          input: '\\\\?\\C:\\Users\\Foo',
          expected: 'c:\\users\\foo',
          label: 'a \\\\?\\ extended-length drive path has its prefix stripped before case-folding',
        },
        {
          input: '\\\\?\\UNC\\Server\\Share\\file.bin',
          expected: '\\\\server\\share\\file.bin',
          label: 'a \\\\?\\UNC\\ extended-length path collapses to the plain UNC form',
        },
        {
          // A `joinPath`-produced path carries `/` unconditionally even on
          // Windows; the containment prefix compare must fold it to `\` too.
          input: 'C:\\repo/sub/file.bin',
          expected: 'c:\\repo\\sub\\file.bin',
          label: 'a forward-slash-separated tail is folded to backslashes',
        },
      ])('Then $label', ({ input, expected }) => {
        // Arrange & Act
        const result = windowsPolicy.normalizeForCompare(input);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a Windows drive-letter path', () => {
    describe('When rootOf is called', () => {
      it('Then returns the drive prefix with trailing separator', () => {
        // Arrange
        const path = 'C:\\Users\\Foo';

        // Act
        const result = windowsPolicy.rootOf(path);

        // Assert
        expect(result).toBe('C:\\');
      });
    });
  });

  describe('Given a UNC path', () => {
    describe('When rootOf is called', () => {
      it('Then returns the server+share prefix', () => {
        // Arrange
        const path = '\\\\server\\share\\file.bin';

        // Act
        const result = windowsPolicy.rootOf(path);

        // Assert
        expect(result).toBe('\\\\server\\share\\');
      });
    });
  });

  describe('Given a drive-relative Windows path (neither UNC nor drive-absolute)', () => {
    describe('When rootOf is called', () => {
      it('Then returns the empty string', () => {
        // Arrange
        const path = 'Users\\Foo';

        // Act
        const result = windowsPolicy.rootOf(path);

        // Assert
        expect(result).toBe('');
      });
    });
  });
});

describe('windowsPolicy.rootOf — parity with path.win32.parse(p).root', () => {
  describe('Given each shape of Windows path root', () => {
    describe('When rootOf is called', () => {
      it.each([
        { input: '\\\\server\\share', label: 'a bare UNC root with no trailing separator' },
        { input: '\\\\server\\share\\', label: 'a UNC root with a trailing separator' },
        { input: '\\\\server\\share\\dir', label: 'a UNC path with a segment past the share' },
        { input: 'C:foo', label: 'a drive-relative path (no separator after the colon)' },
        { input: 'C:\\foo', label: 'a drive-absolute path' },
        { input: 'C:', label: 'a bare drive letter with no segment at all' },
        { input: '\\foo', label: 'a root-relative path with no drive letter' },
        { input: 'foo', label: 'a plain relative path' },
        // Win32 accepts `/` as a separator everywhere `\` is accepted. A
        // POSIX-shaped absolute path reaches this policy whenever a caller
        // hands one in on Windows, and rooting it at `''` would make
        // `realpathNearestExisting` join its segments onto nothing and
        // realpath them against the process cwd.
        { input: '/foo', label: 'a forward-slash root-relative path' },
        { input: '/', label: 'a bare forward-slash root' },
        { input: '/totally/made/up', label: 'a forward-slash absolute path' },
        { input: 'C:/foo', label: 'a drive-absolute path spelled with a forward slash' },
        { input: '//server/share', label: 'a bare UNC root spelled with forward slashes' },
        { input: '//server/share/dir', label: 'a forward-slash UNC path past the share' },
        { input: '', label: 'the empty string' },
      ])('Then it agrees with path.win32.parse(p).root for $label ($input)', ({ input }) => {
        // Arrange
        const expected = nodeWin32Path.parse(input).root;

        // Act
        const result = windowsPolicy.rootOf(input);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('policy capability flags', () => {
  describe('Given a platform', () => {
    describe('When the holdsRawBytes flag of its policy is read', () => {
      it.each([
        { platform: 'linux' as const, expected: true },
        { platform: 'freebsd' as const, expected: true },
        { platform: 'darwin' as const, expected: false },
        { platform: 'win32' as const, expected: false },
      ])('Then it is $expected on $platform', ({ platform, expected }) => {
        // Arrange
        const sut = selectNativePolicy;

        // Act
        const result = sut(platform, {}).holdsRawBytes;

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given utf8NamesPolicy', () => {
    describe('When it is compared with posixPolicy', () => {
      it('Then only holdsRawBytes differs', () => {
        // Arrange
        const sut = utf8NamesPolicy;

        // Act
        const result = { ...sut, holdsRawBytes: true };

        // Assert
        expect(result).toStrictEqual(posixPolicy);
      });
    });
  });

  describe('Given posixPolicy', () => {
    describe('When its capability flags are read', () => {
      it('Then caseInsensitive/windowsSyntax are false and honoursNoFollow/honoursRenameKinds/honoursRmdirKinds are true', () => {
        // Arrange & Act
        const result = {
          caseInsensitive: posixPolicy.caseInsensitive,
          windowsSyntax: posixPolicy.windowsSyntax,
          honoursNoFollow: posixPolicy.honoursNoFollow,
          honoursRenameKinds: posixPolicy.honoursRenameKinds,
          honoursRmdirKinds: posixPolicy.honoursRmdirKinds,
        };

        // Assert
        expect(result).toStrictEqual({
          caseInsensitive: false,
          windowsSyntax: false,
          honoursNoFollow: true,
          honoursRenameKinds: true,
          honoursRmdirKinds: true,
        });
      });
    });
  });

  describe('Given windowsPolicy', () => {
    describe('When its capability flags are read', () => {
      it('Then caseInsensitive/windowsSyntax are true and honoursNoFollow/honoursRenameKinds/honoursRmdirKinds are false', () => {
        // Arrange & Act
        const result = {
          caseInsensitive: windowsPolicy.caseInsensitive,
          windowsSyntax: windowsPolicy.windowsSyntax,
          honoursNoFollow: windowsPolicy.honoursNoFollow,
          honoursRenameKinds: windowsPolicy.honoursRenameKinds,
          honoursRmdirKinds: windowsPolicy.honoursRmdirKinds,
        };

        // Assert
        expect(result).toStrictEqual({
          caseInsensitive: true,
          windowsSyntax: true,
          honoursNoFollow: false,
          honoursRenameKinds: false,
          honoursRmdirKinds: false,
        });
      });
    });
  });
});

describe('a hypothetical case-insensitive POSIX policy (caseInsensitive=true, windowsSyntax=false)', () => {
  // Pins the exact latent break the capability split prevents: before it,
  // both `rootOf` and `normalizeForCompare` were gated on the single
  // `caseInsensitive` flag, so a case-insensitive POSIX policy would have
  // been routed through Windows root parsing and the `/`→`\` separator
  // fold, mangling every POSIX path. Keying both on `windowsSyntax`
  // (false here) instead proves POSIX behaviour survives independently of
  // case sensitivity.
  const hypotheticalCapabilities = { caseInsensitive: true, windowsSyntax: false };

  describe('Given an absolute POSIX path', () => {
    describe('When rootOf is computed for the hypothetical capabilities', () => {
      it('Then it still returns the POSIX root, not a Windows one', () => {
        // Arrange
        const path = '/foo/bar';

        // Act
        const result = rootOfForSyntax(hypotheticalCapabilities.windowsSyntax, path);

        // Assert
        expect(result).toBe('/');
      });
    });
  });

  describe('Given a POSIX path containing a forward slash', () => {
    describe('When normalizeForCompare is computed for the hypothetical capabilities', () => {
      it('Then the separator is left as "/" (no Windows fold) but the case is still folded', () => {
        // Arrange
        const path = '/Foo/Bar';

        // Act
        const result = normalizeForCompareWithCapabilities(hypotheticalCapabilities, path);

        // Assert — case-folded (caseInsensitive: true) but the separator
        // survives untouched (windowsSyntax: false); a pre-split policy
        // would have folded it to "\\foo\\bar" instead.
        expect(result).toBe('/foo/bar');
      });
    });
  });
});
