import { describe, expect, it } from 'vitest';
import { TsgitError } from '../../../src/domain/error.js';
import { isDotGitAlias } from '../../../src/domain/path/verify-path.js';
import {
  type PathSyntaxHost,
  validateWalkedEntryPath,
  validateWorkingTreePath,
  validateWorkingTreePathOn,
} from '../../../src/domain/working-tree-path.js';

const POSIX_HOST: PathSyntaxHost = {};
const WINDOWS_HOST: PathSyntaxHost = { windowsPathSyntax: true };

const expectReject = (input: string): TsgitError => {
  let caught: unknown;
  try {
    validateWorkingTreePath(input);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe('PATHSPEC_OUTSIDE_REPO');
  return caught as TsgitError;
};

const expectWalkedEntryReject = (input: string, host: PathSyntaxHost = POSIX_HOST): TsgitError => {
  let caught: unknown;
  try {
    validateWalkedEntryPath(input, host);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe('PATHSPEC_OUTSIDE_REPO');
  return caught as TsgitError;
};

interface ValidatorUnderTest {
  readonly label: string;
  readonly validate: (input: string) => string;
}

const STRICT_VALIDATORS: ReadonlyArray<ValidatorUnderTest> = [
  { label: 'validateWorkingTreePath', validate: validateWorkingTreePath },
  {
    label: 'validateWorkingTreePathOn a POSIX host',
    validate: (input) => validateWorkingTreePathOn(input, POSIX_HOST),
  },
  {
    label: 'validateWorkingTreePathOn a Windows host',
    validate: (input) => validateWorkingTreePathOn(input, WINDOWS_HOST),
  },
];

const WALKED_VALIDATORS: ReadonlyArray<ValidatorUnderTest> = [
  {
    label: 'validateWalkedEntryPath on a POSIX host',
    validate: (input) => validateWalkedEntryPath(input, POSIX_HOST),
  },
  {
    label: 'validateWalkedEntryPath on a Windows host',
    validate: (input) => validateWalkedEntryPath(input, WINDOWS_HOST),
  },
];

const ALL_VALIDATORS = [...STRICT_VALIDATORS, ...WALKED_VALIDATORS];

const WINDOWS_VALIDATORS: ReadonlyArray<ValidatorUnderTest> = [
  {
    label: 'validateWorkingTreePath',
    validate: validateWorkingTreePath,
  },
  {
    label: 'validateWorkingTreePathOn a Windows host',
    validate: (input) => validateWorkingTreePathOn(input, WINDOWS_HOST),
  },
  {
    label: 'validateWalkedEntryPath on a Windows host',
    validate: (input) => validateWalkedEntryPath(input, WINDOWS_HOST),
  },
];

const refusalData = (act: () => unknown): unknown => {
  try {
    act();
  } catch (err) {
    return (err as TsgitError).data;
  }
  return undefined;
};

const CONTROL_NAMES: ReadonlyArray<string> = [
  'Icon\r',
  'a\tb',
  'a\nb',
  'a\x01b',
  'a\x1bb',
  'a\x1fb',
  'a\x7fb',
];

const asFileAndDirectory = (name: string): ReadonlyArray<string> => [name, `${name}/f`];

describe.each(ALL_VALIDATORS)('$label and control characters', ({ validate }) => {
  describe.each(CONTROL_NAMES.flatMap(asFileAndDirectory))(
    'Given a component holding a control character, %j',
    (input) => {
      describe('When validated', () => {
        it('Then the path is returned unchanged', () => {
          // Arrange
          const sut = validate;

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe(input);
        });
      });
    },
  );

  describe.each(['..\r', '.\n', '.git\r'].flatMap(asFileAndDirectory))(
    'Given a component that only looks like a traversal, %j',
    (input) => {
      describe('When validated', () => {
        it('Then the path is returned unchanged', () => {
          // Arrange
          const sut = validate;

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe(input);
        });
      });
    },
  );

  describe.each([
    { label: 'a `..` component after one holding a control character', input: 'a\r/../x' },
    { label: 'a `..` component before one holding a control character', input: '../\r' },
    { label: 'a `..` component behind one that only looks like it', input: '..\r/../x' },
    { label: 'a `..` component climbing past the root', input: 'a\r/../../x' },
    { label: 'a trailing `..` component', input: 'a\x01/..' },
    { label: 'a `.` component', input: 'a\n/./x' },
    { label: 'an empty component', input: 'a\r//b' },
    { label: 'a leading `/`', input: '/\r' },
    { label: 'a NUL byte after a control character', input: 'a\r\0' },
  ])('Given $label', ({ input }) => {
    describe('When validated', () => {
      it('Then refuses with PATHSPEC_OUTSIDE_REPO carrying the path', () => {
        // Arrange
        const sut = validate;

        // Act
        const result = refusalData(() => sut(input));

        // Assert
        expect(result).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: input });
      });
    });
  });
});

const STRICT_ONLY_REFUSALS = [
  { label: 'a `.git` component after one holding a control character', input: 'a\r/.git/x' },
  { label: 'a `.git` component before one holding a control character', input: '.git/\r' },
  { label: 'a leading colon', input: ':\r' },
  { label: 'a leading drive letter', input: 'C:\r' },
];

describe.each(STRICT_VALIDATORS)('$label and a control character', ({ validate }) => {
  describe.each(STRICT_ONLY_REFUSALS)('Given $label', ({ input }) => {
    describe('When validated', () => {
      it('Then refuses with PATHSPEC_OUTSIDE_REPO carrying the path', () => {
        // Arrange
        const sut = validate;

        // Act
        const result = refusalData(() => sut(input));

        // Assert
        expect(result).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: input });
      });
    });
  });
});

describe.each(WALKED_VALIDATORS)('$label and a control character', ({ validate }) => {
  describe.each(STRICT_ONLY_REFUSALS)('Given $label', ({ input }) => {
    describe('When validated', () => {
      it('Then the path is returned unchanged', () => {
        // Arrange
        const sut = validate;

        // Act
        const result = sut(input);

        // Assert
        expect(result).toBe(input);
      });
    });
  });
});

describe.each(WINDOWS_VALIDATORS)('$label and a backslash', ({ validate }) => {
  describe('Given a backslash beside a control character', () => {
    describe('When validated', () => {
      it('Then refuses with PATHSPEC_OUTSIDE_REPO carrying the path', () => {
        // Arrange
        const sut = validate;

        // Act
        const result = refusalData(() => sut('a\r\\b'));

        // Assert
        expect(result).toEqual({ code: 'PATHSPEC_OUTSIDE_REPO', path: 'a\r\\b' });
      });
    });
  });
});

describe('validateWorkingTreePath', () => {
  describe('Given a plain relative path', () => {
    describe('When validated', () => {
      it('Then returns the branded FilePath', () => {
        // Arrange & Act
        const result = validateWorkingTreePath('a/b.txt');

        // Assert
        expect(result).toBe('a/b.txt');
      });
    });
  });

  describe('Given an empty input', () => {
    describe('When validated', () => {
      it('Then rejects with PATHSPEC_OUTSIDE_REPO carrying the empty input', () => {
        // Arrange & Act
        const err = expectReject('');

        // Assert
        expect((err.data as { path: string }).path).toBe('');
      });
    });
  });

  describe('Given a path containing spaces', () => {
    describe('When validated', () => {
      it('Then accepts it as a valid relative path', () => {
        // Arrange & Act + Assert
        // Kills the StringLiteral mutant on the empty-input guard
        // (`input === ''` -> `input === 'Stryker was here!'`): that string is a
        // legal relative path, so the mutated guard would wrongly reject it.
        expect(validateWorkingTreePath('Stryker was here!')).toBe('Stryker was here!');
      });
    });
  });

  describe('Given a path that exceeds 4096 bytes', () => {
    describe('When validated', () => {
      it('Then returns the input unchanged', () => {
        // Arrange
        const sut = validateWorkingTreePath;
        // 16 × 255 + 15 separators + '/a' = 4097 bytes, every component legal.
        const input = `${Array.from({ length: 16 }, () => 'a'.repeat(255)).join('/')}/a`;

        // Act + Assert
        expect(sut(input)).toBe(input);
      });
    });
  });

  describe('Given a path exceeding 4096 bytes but with every component legal', () => {
    describe('When validated', () => {
      it('Then returns the input unchanged', () => {
        // Arrange
        const sut = validateWorkingTreePath;
        const input = Array.from({ length: 25 }, () => 'a'.repeat(200)).join('/');

        // Act + Assert
        expect(sut(input)).toBe(input);
      });
    });
  });

  describe('Given a path of exactly 4096 bytes (composed of legal components)', () => {
    describe('When validated', () => {
      it('Then accepts (boundary)', () => {
        // Arrange
        // Kills the `>` → `>=` mutant on the path-byte guard.
        // 16 segments × 254 chars + 15 slashes = 4079. Add '/' + 16 chars
        // → 4096 total, 17 components each ≤ 255 bytes.
        const segment = 'a'.repeat(254);
        const head = Array.from({ length: 16 }, () => segment).join('/');
        const padded = `${head}/${'a'.repeat(16)}`;
        expect(padded.length).toBe(4096);

        // Act + Assert
        expect(validateWorkingTreePath(padded)).toBe(padded);
      });
    });
  });

  describe('Given a leading `/` (absolute path)', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        // Kills the MethodExpression mutant (startsWith → endsWith).
        expectReject('/etc/passwd');
      });
    });
  });

  describe('Given a path ending with `/` (trailing slash)', () => {
    describe('When validated', () => {
      it('Then rejects with empty-component reason (the endsWith mutant would let this through if startsWith→endsWith got applied)', () => {
        // Arrange & Act + Assert — `/etc/passwd` doesn't end with `/` so flipping
        // startsWith→endsWith would accept it. This test pins that the leaf
        // check is on the START, not the END.
        expectReject('foo/');
      });
    });
  });

  describe('Given a backslash in the path', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectReject('a\\b');
      });
    });
  });

  describe('Given a NUL byte in the path', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectReject('a\0b');
      });
    });
  });

  describe('Given a `.` component', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectReject('a/./b');
      });
    });
  });

  describe('Given a `..` component', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectReject('a/../b');
      });
    });
  });

  describe('Given a component longer than 255 bytes', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange
        const input = `a/${'b'.repeat(256)}/c`;

        // Act + Assert
        expect(validateWorkingTreePath(input)).toBe(input);
      });
    });
  });

  describe('Given a component exactly 255 bytes', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange
        const long = 'b'.repeat(255);

        // Act + Assert
        expect(validateWorkingTreePath(`a/${long}/c`)).toBe(`a/${long}/c`);
      });
    });
  });

  describe('Given a non-ASCII component whose UTF-8 byte length exceeds 255', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange — 90 × 3-byte chars = 270 bytes.
        const nonAscii = '€'.repeat(90);

        // Act + Assert
        expect(validateWorkingTreePath(`a/${nonAscii}/c`)).toBe(`a/${nonAscii}/c`);
      });
    });
  });

  describe('Given a non-ASCII component whose UTF-8 byte length is exactly 255', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange — 85 × 3-byte chars = 255 bytes.
        const nonAscii = '€'.repeat(85);

        // Act + Assert
        expect(validateWorkingTreePath(`a/${nonAscii}/c`)).toBe(`a/${nonAscii}/c`);
      });
    });
  });

  describe('Given a leading single-letter drive-letter qualifier (`a:b`)', () => {
    describe('When validated', () => {
      it('Then rejects (drive-letter / pathspec-magic-lookalike guard)', () => {
        // Arrange & Act + Assert
        expectReject('a:b');
      });
    });
  });

  describe('Given a bare leading `:` (pathspec-magic lookalike)', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectReject(':foo');
      });
    });
  });

  describe('Given a `:` that is NOT leading (POSIX-legal, git accepts)', () => {
    describe('When validated', () => {
      it.each([
        { label: 'a colon inside the first component', path: 'foo:bar/x' },
        { label: 'a colon inside a nested component', path: 'dir/C:evil' },
      ])('Then $label is accepted, not rejected', ({ path }) => {
        // Arrange & Act + Assert — pinned against git 2.55: `git add` stages
        // both without complaint. The old guard rejected any `:` in any
        // component; only a LEADING `:` is a git-parity/drive-letter hazard.
        expect(validateWorkingTreePath(path)).toBe(path);
      });
    });
  });

  describe('Given a `.git` component (lowercase)', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectReject('a/.git/b');
      });
    });
  });

  describe('Given a `.GIT` (uppercase) component', () => {
    describe('When validated', () => {
      it('Then rejects (case-insensitive)', () => {
        // Arrange & Act + Assert
        expectReject('a/.GIT/b');
      });
    });
  });

  describe('Given a `.git ` (trailing space) component', () => {
    describe('When validated', () => {
      it('Then rejects (NTFS hardening)', () => {
        // Arrange & Act + Assert
        expectReject('a/.git /b');
      });
    });
  });

  describe('Given a component containing control byte 0x%s', () => {
    describe('When validated', () => {
      it.each([0x00])('Then rejects', (code) => {
        // Arrange
        const input = `a/x${String.fromCharCode(code)}y/c`;

        // Act + Assert
        expectReject(input);
      });
    });
  });

  describe('Given a component holding a space', () => {
    describe('When validated', () => {
      it('Then accepts', () => {
        // Arrange & Act + Assert
        expect(validateWorkingTreePath('a/b c/d')).toBe('a/b c/d');
      });
    });
  });

  describe('Given a path with NO `\\\\` and the backslash guard short-circuit', () => {
    describe('When validated', () => {
      it('Then accepts (kills the false-mutant on the backslash check)', () => {
        // Arrange & Act + Assert
        // Direct positive that exercises the `if (input.includes('\\'))` branch
        // via the negative case — accepted path means the conditional was false.
        expect(validateWorkingTreePath('a/b')).toBe('a/b');
      });
    });
  });
});

describe('isDotGitAlias', () => {
  describe('Given the literal ".git"', () => {
    describe('When checked', () => {
      it('Then returns true', () => {
        // Arrange & Act
        const result = isDotGitAlias('.git');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given an unrelated name', () => {
    describe('When checked', () => {
      it('Then returns false', () => {
        // Arrange & Act
        const result = isDotGitAlias('src');

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given ".git." (trailing dot)', () => {
    describe('When checked', () => {
      it('Then returns true (NTFS variant)', () => {
        // Arrange & Act
        const result = isDotGitAlias('.git.');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given ".git " (trailing space)', () => {
    describe('When checked', () => {
      it('Then returns true (NTFS variant)', () => {
        // Arrange & Act
        const result = isDotGitAlias('.git ');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given ".GIT"', () => {
    describe('When checked', () => {
      it('Then returns true (case-insensitive)', () => {
        // Arrange & Act
        const result = isDotGitAlias('.GIT');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given ".gitignore"', () => {
    describe('When checked', () => {
      it('Then returns false', () => {
        // Arrange & Act
        const result = isDotGitAlias('.gitignore');

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given the NTFS short name "git~1"', () => {
    describe('When checked', () => {
      it('Then returns true', () => {
        // Arrange & Act
        const result = isDotGitAlias('git~1');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given the NTFS alternate-data-stream form ".git:$INDEX_ALLOCATION"', () => {
    describe('When checked', () => {
      it('Then returns true', () => {
        // Arrange & Act
        const result = isDotGitAlias('.git:$INDEX_ALLOCATION');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given the HFS+ ignorable-codepoint form ".g<ZWNJ>it"', () => {
    describe('When checked', () => {
      it('Then returns true', () => {
        // Arrange & Act
        const result = isDotGitAlias(`.g${String.fromCodePoint(0x200c)}it`);

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('validateWorkingTreePath — widened `.git`-alias matrix', () => {
  describe('Given a `git~1` component', () => {
    describe('When validated', () => {
      it('Then rejects (NTFS short-name alias)', () => {
        // Arrange & Act + Assert
        expectReject('a/git~1/b');
      });
    });
  });

  describe('Given a `.git:$INDEX_ALLOCATION` component', () => {
    describe('When validated', () => {
      it('Then rejects via isDotGitAlias (the NTFS-stream alias detection), not the leading-colon guard — the `:` here is not leading', () => {
        // Arrange & Act + Assert
        expectReject('a/.git:$INDEX_ALLOCATION/b');
      });
    });
  });

  describe('Given a `.g<ZWNJ>it` component', () => {
    describe('When validated', () => {
      it('Then rejects (HFS+ ignorable-codepoint alias)', () => {
        // Arrange & Act + Assert
        expectReject(`a/.g${String.fromCodePoint(0x200c)}it/b`);
      });
    });
  });
});

describe('validateWalkedEntryPath', () => {
  describe('Given a plain relative path', () => {
    describe('When validated', () => {
      it('Then returns the branded FilePath', () => {
        // Arrange & Act
        const result = validateWalkedEntryPath('a/b.txt', POSIX_HOST);

        // Assert
        expect(result).toBe('a/b.txt');
      });
    });
  });

  describe("Given a name from git's widened `.git`-alias matrix — accepted here, unlike validateWorkingTreePath", () => {
    describe('When validated', () => {
      it.each([
        { label: 'git~1 (NTFS short-name alias)', path: 'a/git~1/b' },
        {
          label: '.git:$INDEX_ALLOCATION (NTFS alternate-data-stream alias)',
          path: 'a/.git:$INDEX_ALLOCATION/b',
        },
        { label: '.git. (trailing dot)', path: 'a/.git./b' },
        { label: '.git  (trailing space)', path: 'a/.git /b' },
        {
          label: '.g<ZWNJ>it (HFS+ ignorable-codepoint alias)',
          path: `a/.g${String.fromCodePoint(0x200c)}it/b`,
        },
      ])('Then $label is walked as an ordinary path — not rejected', ({ path }) => {
        // Arrange & Act + Assert — this is the narrow-walk boundary's whole
        // point: an on-disk entry shaped like a `.git` alias is not a
        // traversal hazard, so a real `readdir` result must reach the
        // walker's yield, exactly as git's own directory walk does.
        expect(validateWalkedEntryPath(path, POSIX_HOST)).toBe(path);
      });
    });
  });

  describe('Given the empty input', () => {
    describe('When validated', () => {
      it('Then rejects with PATHSPEC_OUTSIDE_REPO carrying the empty input', () => {
        // Arrange & Act
        const err = expectWalkedEntryReject('');

        // Assert
        expect((err.data as { path: string }).path).toBe('');
      });
    });
  });

  describe('Given a path that exceeds 4096 bytes', () => {
    describe('When validated', () => {
      it('Then returns the input unchanged', () => {
        // Arrange
        const sut = (p: string) => validateWalkedEntryPath(p, POSIX_HOST);
        // 16 × 255 + 15 separators + '/a' = 4097 bytes, every component legal.
        const input = `${Array.from({ length: 16 }, () => 'a'.repeat(255)).join('/')}/a`;

        // Act + Assert
        expect(sut(input)).toBe(input);
      });
    });
  });

  describe('Given a leading `/` (absolute path)', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectWalkedEntryReject('/etc/passwd');
      });
    });
  });

  describe('Given a backslash in the path on a Windows path-syntax host', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectWalkedEntryReject('a\\b', WINDOWS_HOST);
      });
    });
  });

  describe('Given a backslash in the path on a POSIX host', () => {
    describe('When validated', () => {
      it('Then returns the path, a legal file name byte', () => {
        // Arrange
        const sut = validateWalkedEntryPath;

        // Act
        const result = sut('a\\b', POSIX_HOST);

        // Assert
        expect(result).toBe('a\\b');
      });
    });
  });

  describe('Given a NUL byte in the path', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectWalkedEntryReject('a\0b');
      });
    });
  });

  describe('Given a `.` component', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectWalkedEntryReject('a/./b');
      });
    });
  });

  describe('Given a `..` component', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert — the exact hazard the walker's
        // defence-in-depth exists for: a malicious adapter returning `..`.
        expectWalkedEntryReject('a/../b');
      });
    });
  });

  describe('Given an empty component (trailing or doubled separator)', () => {
    describe('When validated', () => {
      it('Then rejects', () => {
        // Arrange & Act + Assert
        expectWalkedEntryReject('a//b');
      });
    });
  });

  describe('Given a component longer than 255 bytes', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange
        const input = `a/${'b'.repeat(256)}/c`;

        // Act + Assert
        expect(validateWalkedEntryPath(input, POSIX_HOST)).toBe(input);
      });
    });
  });

  describe('Given a non-ASCII component whose UTF-8 byte length exceeds 255', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange — 90 × 3-byte chars = 270 bytes.
        const nonAscii = '€'.repeat(90);

        // Act + Assert
        expect(validateWalkedEntryPath(`a/${nonAscii}/c`, POSIX_HOST)).toBe(`a/${nonAscii}/c`);
      });
    });
  });

  describe('Given a non-ASCII component whose UTF-8 byte length is exactly 255', () => {
    describe('When validated', () => {
      it('Then accepts it', () => {
        // Arrange
        const nonAscii = '€'.repeat(85);

        // Act + Assert
        expect(validateWalkedEntryPath(`a/${nonAscii}/c`, POSIX_HOST)).toBe(`a/${nonAscii}/c`);
      });
    });
  });

  describe('Given a component containing control byte 0x%s', () => {
    describe('When validated', () => {
      it.each([0x00])('Then rejects', (code) => {
        // Arrange
        const input = `a/x${String.fromCharCode(code)}y/c`;

        // Act + Assert
        expectWalkedEntryReject(input);
      });
    });
  });

  describe('Given a `:` character in a component', () => {
    describe('When validated', () => {
      it('Then accepts — the NTFS ADS/drive-letter guard is a pathspec-input concern, not a walk hazard', () => {
        // Arrange & Act + Assert
        expect(validateWalkedEntryPath('a:b', POSIX_HOST)).toBe('a:b');
      });
    });
  });
});

describe('validateWorkingTreePathOn', () => {
  describe('Given a backslash in the path on a POSIX host', () => {
    describe('When validated', () => {
      it('Then returns the path — a backslash is an ordinary file-name byte', () => {
        // Arrange
        const sut = validateWorkingTreePathOn;

        // Act
        const result = sut('a\\b', POSIX_HOST);

        // Assert
        expect(result).toBe('a\\b');
      });
    });
  });

  describe('Given a backslash in the path on a Windows path-syntax host', () => {
    describe('When validated', () => {
      it('Then refuses with PATHSPEC_OUTSIDE_REPO carrying the path', () => {
        // Arrange
        const sut = validateWorkingTreePathOn;
        let caught: unknown;

        // Act
        try {
          sut('a\\b', WINDOWS_HOST);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'PATHSPEC_OUTSIDE_REPO',
          path: 'a\\b',
        });
      });
    });
  });

  describe.each([
    { label: 'a .git component', input: 'a/.git/b' },
    { label: 'a leading colon', input: ':magic' },
  ])('Given $label on a POSIX host', ({ input }) => {
    describe('When validated', () => {
      it('Then still refuses with PATHSPEC_OUTSIDE_REPO carrying the path', () => {
        // Arrange
        const sut = validateWorkingTreePathOn;
        let caught: unknown;

        // Act
        try {
          sut(input, POSIX_HOST);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'PATHSPEC_OUTSIDE_REPO',
          path: input,
        });
      });
    });
  });
});
