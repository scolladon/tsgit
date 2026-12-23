import { describe, expect, it } from 'vitest';
import {
  ambiguousOidPrefix,
  atomicPushUnsupported,
  branchMarkUnresolved,
  cleanFilterFailed,
  fetchRefspecConflict,
  fetchRejected,
  filterUnsupportedCapability,
  formatPlaceholderUnsupported,
  grepLineTooLong,
  invalidPushDefault,
  invalidSequencerTodo,
  noPromisorRemote,
  pathNotInTree,
  pullNoMergeCandidates,
  pushDefaultNothing,
  pushDetachedNoRefspec,
  pushNoRefsInCommon,
  pushRefspecUnmatched,
  pushRemoteNotUpstream,
  pushSourceUnmatched,
  pushUpstreamNameMismatch,
  rebaseRevisionInvalid,
  remoteRefNotFound,
  signedPushUnsupported,
  signerFailed,
  signingFailed,
  smudgeFilterFailed,
  textconvFailed,
  timestampOutOfRange,
  trackingAmbiguous,
  trackingInheritRebaseMultiple,
  upstreamMissing,
  upstreamNotBranch,
  worktreeFileAbsent,
} from '../../../src/domain/commands/error.js';
import { invalidHunkHeadingPattern } from '../../../src/domain/diff/error.js';
import {
  basename,
  dirname,
  invalidCommitName,
  invalidWalkInput,
  operationAborted,
  orderInvariantViolation,
  pathTooLong,
  snapshotRequired,
  TsgitError as TsgitErrorClass,
  type TsgitErrorData,
  workdirRace,
} from '../../../src/domain/error.js';
import {
  compressFailed,
  decompressFailed,
  directoryNotEmpty,
  fileExists,
  fileNotFound,
  hashFailed,
  httpError,
  mvBadSource,
  mvDestinationBeyondSymlink,
  mvDestinationDirectoryMissing,
  mvDestinationExists,
  mvDestinationNotDirectory,
  mvIntoSelf,
  mvMultipleSourcesSameTarget,
  mvOverlappingSources,
  mvSourceConflicted,
  mvSourceDirectoryEmpty,
  mvSourceNotTracked,
  networkError,
  notADirectory,
  noUpstreamConfigured,
  permissionDenied,
  type TsgitError,
  unsupportedOperation,
} from '../../../src/domain/index.js';
import type { AmbiguousCandidate } from '../../../src/domain/objects/ambiguous-candidate.js';
import type { FilePath, ObjectId, RefName } from '../../../src/domain/objects/index.js';
import { invalidFilterSpec, remoteFilterUnsupported } from '../../../src/domain/protocol/error.js';
import type { WorkdirStat } from '../../../src/domain/snapshot/index.js';

describe('domain error — AdapterError', () => {
  describe('factory functions', () => {
    describe("Given fileNotFound('/repo/missing.txt')", () => {
      describe('When checking data', () => {
        it('Then code is FILE_NOT_FOUND and path preserved', () => {
          // Arrange & Act
          const result = fileNotFound('/repo/missing.txt');

          // Assert
          expect(result.data).toEqual({ code: 'FILE_NOT_FOUND', path: '/repo/missing.txt' });
        });
      });
    });

    describe("Given pathTooLong('/repo/.git/refs/heads/overlong')", () => {
      describe('When checking data', () => {
        it('Then code is PATH_TOO_LONG and path preserved', () => {
          // Arrange & Act
          const result = pathTooLong('/repo/.git/refs/heads/overlong');

          // Assert
          expect(result.data).toEqual({
            code: 'PATH_TOO_LONG',
            path: '/repo/.git/refs/heads/overlong',
          });
        });
      });
    });

    describe("Given fileExists('/repo/already.txt')", () => {
      describe('When checking data', () => {
        it('Then code is FILE_EXISTS and path preserved', () => {
          // Arrange & Act
          const result = fileExists('/repo/already.txt');

          // Assert
          expect(result.data).toEqual({ code: 'FILE_EXISTS', path: '/repo/already.txt' });
        });
      });
    });

    describe("Given notADirectory('/repo/file.txt')", () => {
      describe('When checking data', () => {
        it('Then code is NOT_A_DIRECTORY and path preserved', () => {
          // Arrange & Act
          const result = notADirectory('/repo/file.txt');

          // Assert
          expect(result.data).toEqual({ code: 'NOT_A_DIRECTORY', path: '/repo/file.txt' });
        });
      });
    });

    describe("Given directoryNotEmpty('/repo/dir')", () => {
      describe('When checking data', () => {
        it('Then code is DIRECTORY_NOT_EMPTY and path preserved', () => {
          // Arrange & Act
          const result = directoryNotEmpty('/repo/dir');

          // Assert
          expect(result.data).toEqual({ code: 'DIRECTORY_NOT_EMPTY', path: '/repo/dir' });
        });
      });
    });

    describe("Given permissionDenied('/etc/shadow')", () => {
      describe('When checking data', () => {
        it('Then code is PERMISSION_DENIED and path preserved', () => {
          // Arrange & Act
          const result = permissionDenied('/etc/shadow');

          // Assert
          expect(result.data).toEqual({ code: 'PERMISSION_DENIED', path: '/etc/shadow' });
        });
      });
    });

    describe("Given unsupportedOperation('symlink', 'OPFS does not support')", () => {
      describe('When checking data', () => {
        it('Then code, operation, reason populated', () => {
          // Arrange & Act
          const result = unsupportedOperation('symlink', 'OPFS does not support');

          // Assert
          expect(result.data).toEqual({
            code: 'UNSUPPORTED_OPERATION',
            operation: 'symlink',
            reason: 'OPFS does not support',
          });
        });
      });
    });

    describe("Given hashFailed('crypto.subtle unavailable')", () => {
      describe('When checking data', () => {
        it('Then code is HASH_FAILED and reason preserved', () => {
          // Arrange & Act
          const result = hashFailed('crypto.subtle unavailable');

          // Assert
          expect(result.data).toEqual({ code: 'HASH_FAILED', reason: 'crypto.subtle unavailable' });
        });
      });
    });

    describe("Given compressFailed('zlib error')", () => {
      describe('When checking data', () => {
        it('Then code is COMPRESS_FAILED and reason preserved', () => {
          // Arrange & Act
          const result = compressFailed('zlib error');

          // Assert
          expect(result.data).toEqual({ code: 'COMPRESS_FAILED', reason: 'zlib error' });
        });
      });
    });

    describe("Given decompressFailed('corrupt data')", () => {
      describe('When checking data', () => {
        it('Then code is DECOMPRESS_FAILED and reason preserved', () => {
          // Arrange & Act
          const result = decompressFailed('corrupt data');

          // Assert
          expect(result.data).toEqual({ code: 'DECOMPRESS_FAILED', reason: 'corrupt data' });
        });
      });
    });

    describe("Given httpError(404, 'Not Found')", () => {
      describe('When checking data', () => {
        it('Then code, statusCode, reason populated', () => {
          // Arrange & Act
          const result = httpError(404, 'Not Found');

          // Assert
          expect(result.data).toEqual({ code: 'HTTP_ERROR', statusCode: 404, reason: 'Not Found' });
        });
      });
    });

    describe("Given networkError('Connection refused')", () => {
      describe('When checking data', () => {
        it('Then code is NETWORK_ERROR and reason preserved', () => {
          // Arrange & Act
          const result = networkError('Connection refused');

          // Assert
          expect(result.data).toEqual({ code: 'NETWORK_ERROR', reason: 'Connection refused' });
        });
      });
    });
  });

  describe('TsgitError class (AdapterError)', () => {
    describe('Given an adapter TsgitError', () => {
      describe('When checking instanceof Error', () => {
        it('Then returns true', () => {
          // Arrange & Act
          const result = fileNotFound('/x');

          // Assert
          expect(result).toBeInstanceOf(Error);
        });
      });
      describe('When accessing .name', () => {
        it("Then equals 'TsgitError'", () => {
          // Arrange & Act
          const result = fileNotFound('/x');

          // Assert
          expect(result.name).toBe('TsgitError');
        });
      });
      describe('When accessing.message', () => {
        it('Then contains the error code', () => {
          // Arrange & Act
          const result = fileNotFound('/x');

          // Assert
          expect(result.message).toContain('FILE_NOT_FOUND');
        });
      });
    });
  });

  describe('path sanitization in error.message (security)', () => {
    describe('Given FILE_NOT_FOUND with absolute path', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and basename ONLY (not full path)', () => {
          // Arrange & Act
          const result = fileNotFound('/etc/passwd/secret.txt');

          // Assert
          expect(result.message).toContain('file not found: secret.txt');
          expect(result.message).not.toContain('/etc/passwd');
          expect(result.data.code === 'FILE_NOT_FOUND' && result.data.path).toBe(
            '/etc/passwd/secret.txt',
          );
        });
      });
    });

    describe('Given FILE_EXISTS with absolute path', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and basename ONLY', () => {
          // Arrange & Act
          const result = fileExists('/home/user/.ssh/id_rsa');

          // Assert
          expect(result.message).toContain('file already exists: id_rsa');
          expect(result.message).not.toContain('/home/user');
        });
      });
    });

    describe('Given NOT_A_DIRECTORY with absolute path', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and basename ONLY', () => {
          // Arrange & Act
          const result = notADirectory('/var/lib/data.txt');

          // Assert
          expect(result.message).toContain('not a directory: data.txt');
          expect(result.message).not.toContain('/var/lib');
        });
      });
    });

    describe('Given DIRECTORY_NOT_EMPTY with absolute path', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and basename ONLY', () => {
          // Arrange & Act
          const result = directoryNotEmpty('/var/lib/old-dir');

          // Assert
          expect(result.message).toContain('directory not empty: old-dir');
          expect(result.message).not.toContain('/var/lib');
        });
      });
    });

    describe('Given PERMISSION_DENIED with absolute path', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and basename ONLY', () => {
          // Arrange & Act
          const result = permissionDenied('/private/keys/secret.pem');

          // Assert
          expect(result.message).toContain('permission denied: secret.pem');
          expect(result.message).not.toContain('/private/keys');
        });
      });
    });

    describe('Given PATH_TOO_LONG with absolute path', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and basename ONLY', () => {
          // Arrange & Act
          const result = pathTooLong('/repo/.git/refs/heads/overlong');

          // Assert
          expect(result.message).toBe('PATH_TOO_LONG: file name too long: overlong');
          expect(result.message).not.toContain('/repo/.git/refs/heads');
        });
      });
    });
  });

  describe('extractDetail message formatting', () => {
    describe('Given UNSUPPORTED_OPERATION', () => {
      describe('When reading message', () => {
        it('Then contains operation and reason', () => {
          // Arrange & Act
          const result = unsupportedOperation('symlink', 'OPFS does not support');

          // Assert
          expect(result.message).toContain('symlink');
          expect(result.message).toContain('OPFS does not support');
        });
      });
    });

    describe('Given HASH_FAILED', () => {
      describe('When reading message', () => {
        it('Then contains sanitized prefix and reason', () => {
          // Arrange & Act
          const result = hashFailed('subtle.digest threw');

          // Assert
          expect(result.message).toContain('hash computation failed: subtle.digest threw');
        });
      });
    });

    describe('Given NO_UPSTREAM_CONFIGURED', () => {
      describe('When reading message', () => {
        it('Then names the branch with no tracking information', () => {
          // Arrange & Act
          const result = noUpstreamConfigured('refs/heads/main' as RefName);

          // Assert
          expect(result.message).toContain('no upstream configured for refs/heads/main');
        });
      });
    });

    describe('Given BRANCH_MARK_UNRESOLVED', () => {
      describe('When reading message', () => {
        it('Then names the reason the mark names no ref', () => {
          // Arrange & Act
          const result = branchMarkUnresolved({ reason: 'detached-head' });

          // Assert
          expect(result.message).toContain('branch mark unresolved: detached-head');
        });
      });
    });

    describe('Given REBASE_REVISION_INVALID', () => {
      describe('When reading message', () => {
        it('Then names the reason and the revision', () => {
          // Arrange & Act
          const result = rebaseRevisionInvalid({ reason: 'invalid-upstream', revision: 'absent' });

          // Assert
          expect(result.message).toContain('rebase revision invalid: invalid-upstream absent');
        });
      });
    });

    describe('Given COMPRESS_FAILED', () => {
      describe('When reading message', () => {
        it('Then contains exact sanitized prefix (not the decompression prefix)', () => {
          // Arrange & Act
          const result = compressFailed('zlib deflateSync failed');

          // Assert — `decompression failed:...` is a distinct case; the message must not fall through to it.
          expect(result.message).toContain(
            'COMPRESS_FAILED: compression failed: zlib deflateSync failed',
          );
          expect(result.message).not.toContain('decompression failed');
        });
      });
    });

    describe('Given DECOMPRESS_FAILED', () => {
      describe('When reading message', () => {
        it('Then contains reason', () => {
          // Arrange & Act
          const result = decompressFailed('invalid inflate stream');

          // Assert
          expect(result.message).toContain('invalid inflate stream');
        });
      });
    });

    describe('Given HTTP_ERROR', () => {
      describe('When reading message', () => {
        it('Then contains status code and reason', () => {
          // Arrange & Act
          const result = httpError(500, 'Internal Server Error');

          // Assert
          expect(result.message).toContain('500');
          expect(result.message).toContain('Internal Server Error');
        });
      });
    });

    describe('Given NETWORK_ERROR', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with reason', () => {
          // Arrange & Act
          const result = networkError('DNS resolution failed');

          // Assert
          expect(result.message).toBe('NETWORK_ERROR: network error: DNS resolution failed');
        });
      });
    });

    describe('Given OPERATION_ABORTED', () => {
      describe('When reading message', () => {
        it('Then equals the documented constant format', () => {
          // Arrange & Act
          const result = operationAborted();

          // Assert
          expect(result.message).toBe('OPERATION_ABORTED: operation aborted');
        });
      });
    });

    describe.each([
      [{ code: 'REVISION_WALK_FAILED' }, 'REVISION_WALK_FAILED: revision walk setup failed'],
      [
        { code: 'REVISION_WALK_FAILED', commit: 'abc123' },
        'REVISION_WALK_FAILED: Failed to traverse parents of commit abc123',
      ],
    ] as const)('Given REVISION_WALK_FAILED %o', (data, expected) => {
      describe('When reading message', () => {
        it("Then reads as git's walk death", () => {
          // Arrange & Act
          const result = new TsgitErrorClass(data as never);

          // Assert
          expect(result.message).toBe(expected);
        });
      });
    });

    describe('Given COMMIT_LOOKUP_FAILED', () => {
      describe('When reading message', () => {
        it("Then reads as git's graph parent death", () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'COMMIT_LOOKUP_FAILED',
            id: 'abc123' as never,
          });

          // Assert
          expect(result.message).toBe('COMMIT_LOOKUP_FAILED: could not find commit abc123');
        });
      });
    });

    describe('Given TREE_ENTRY_TYPE_MISMATCH', () => {
      describe('When reading message', () => {
        it('Then reads as git names the entry, its tree and its mode', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'TREE_ENTRY_TYPE_MISMATCH',
            tree: 'abc123' as never,
            entry: 'b',
            mode: 'blob',
          });

          // Assert
          expect(result.message).toBe(
            "TREE_ENTRY_TYPE_MISMATCH: entry 'b' in tree abc123 has blob mode, but is not a blob",
          );
        });
      });
    });

    describe('Given TREE_CYCLE_DETECTED', () => {
      describe('When reading message', () => {
        it('Then contains id', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'TREE_CYCLE_DETECTED',
            id: 'abc123' as never,
          });

          // Assert
          expect(result.message).toContain('tree cycle detected: abc123');
        });
      });
    });

    describe('Given BAD_TREE_OBJECT', () => {
      describe('When reading message', () => {
        it("Then reads as git's walk death on the tree", () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'BAD_TREE_OBJECT', id: 'abc123' as never });

          // Assert
          expect(result.message).toBe('BAD_TREE_OBJECT: bad tree object abc123');
        });
      });
    });

    describe('Given LOOSE_OBJECT_CORRUPT', () => {
      describe('When reading message', () => {
        it("Then reads as git's corrupt loose object line", () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'LOOSE_OBJECT_CORRUPT',
            id: 'abc123' as never,
          });

          // Assert
          expect(result.message).toBe('LOOSE_OBJECT_CORRUPT: corrupt loose object abc123');
        });
      });
    });

    describe('Given TREE_UNREADABLE', () => {
      describe('When reading message', () => {
        it("Then reads as git's death reading the tree", () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'TREE_UNREADABLE', id: 'abc123' as never });

          // Assert
          expect(result.message).toBe('TREE_UNREADABLE: unable to read tree (abc123)');
        });
      });
    });

    describe('Given TREE_DEPTH_EXCEEDED', () => {
      describe('When reading message', () => {
        it('Then contains depth', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'TREE_DEPTH_EXCEEDED', depth: 42 });

          // Assert
          expect(result.message).toContain('tree depth exceeded: 42');
        });
      });
    });

    describe.each([
      {
        reason: 'syntax',
        pattern: '(',
        message: 'INVALID_HUNK_HEADING_PATTERN: invalid regexp to look for hunk header: (',
      },
      {
        reason: 'negated-last',
        pattern: '!^x',
        message: 'INVALID_HUNK_HEADING_PATTERN: last expression must not be negated: !^x',
      },
    ] as const)('Given a heading pattern refused for $reason', ({ reason, pattern, message }) => {
      describe('When invalidHunkHeadingPattern builds the error', () => {
        it('Then it carries the pattern, the reason and the message of git', () => {
          // Arrange
          const sut = invalidHunkHeadingPattern;

          // Act
          const result = sut(pattern, reason);

          // Assert
          expect(result.data).toEqual({ code: 'INVALID_HUNK_HEADING_PATTERN', pattern, reason });
          expect(result.message).toBe(message);
        });
      });
    });

    describe('Given INVALID_DIFF_INPUT', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with reason', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'INVALID_DIFF_INPUT',
            reason: 'tree is null',
          });

          // Assert
          expect(result.message).toBe('INVALID_DIFF_INPUT: invalid diff input: tree is null');
        });
      });
    });

    describe('Given OBJECT_NOT_FOUND', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with id', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'OBJECT_NOT_FOUND',
            id: 'deadbeef' as never,
          });

          // Assert
          expect(result.message).toBe('OBJECT_NOT_FOUND: object not found: deadbeef');
        });
      });
    });

    describe('Given OBJECT_HASH_MISMATCH', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with expected and actual', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'OBJECT_HASH_MISMATCH',
            expected: 'aaa' as never,
            actual: 'bbb' as never,
          });

          // Assert
          expect(result.message).toBe(
            'OBJECT_HASH_MISMATCH: object hash mismatch: expected=aaa actual=bbb',
          );
        });
      });
    });

    describe('Given UNEXPECTED_OBJECT_TYPE', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with expected, actual and id', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'UNEXPECTED_OBJECT_TYPE',
            expected: 'commit' as never,
            actual: 'blob' as never,
            id: 'cafe' as never,
          });

          // Assert
          expect(result.message).toBe(
            'UNEXPECTED_OBJECT_TYPE: unexpected object type: expected=commit actual=blob id=cafe',
          );
        });
      });
    });

    describe('Given TREE_ENTRY_LIMIT_EXCEEDED', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with count and limit', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'TREE_ENTRY_LIMIT_EXCEEDED',
            count: 9001,
            limit: 4096,
          });

          // Assert
          expect(result.message).toBe(
            'TREE_ENTRY_LIMIT_EXCEEDED: tree entry limit exceeded: count=9001 limit=4096',
          );
        });
      });
    });

    describe('Given REF_NOT_FOUND', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with name', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'REF_NOT_FOUND',
            name: 'refs/heads/missing' as never,
          });

          // Assert
          expect(result.message).toBe('REF_NOT_FOUND: ref not found: refs/heads/missing');
        });
      });
    });

    describe('Given REF_CHAIN_TOO_DEEP', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with depth and joined chain', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'REF_CHAIN_TOO_DEEP',
            depth: 6,
            chain: ['HEAD', 'refs/heads/a', 'refs/heads/b'] as never,
          });

          // Assert
          expect(result.message).toBe(
            'REF_CHAIN_TOO_DEEP: ref chain too deep: depth=6 chain=HEAD->refs/heads/a->refs/heads/b',
          );
        });
      });
    });

    describe('Given REF_CYCLE_DETECTED', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with joined chain', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'REF_CYCLE_DETECTED',
            chain: ['refs/heads/a', 'refs/heads/b', 'refs/heads/a'] as never,
          });

          // Assert
          expect(result.message).toBe(
            'REF_CYCLE_DETECTED: ref cycle detected: refs/heads/a->refs/heads/b->refs/heads/a',
          );
        });
      });
    });

    describe('Given REF_LOCKED', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with name', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'REF_LOCKED',
            name: 'refs/heads/main' as never,
          });

          // Assert
          expect(result.message).toBe('REF_LOCKED: ref locked: refs/heads/main');
        });
      });
    });

    describe('Given REF_UPDATE_CONFLICT', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with name, expected and actual', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'REF_UPDATE_CONFLICT',
            name: 'refs/heads/main' as never,
            expected: 'aaa' as never,
            actual: 'bbb' as never,
          });

          // Assert
          expect(result.message).toBe(
            'REF_UPDATE_CONFLICT: ref update conflict: name=refs/heads/main expected=aaa actual=bbb',
          );
        });
      });
    });

    describe('Given INVALID_WALK_INPUT', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with reason', () => {
          // Arrange & Act
          const result = invalidWalkInput('start commit is undefined');

          // Assert
          expect(result.message).toBe(
            'INVALID_WALK_INPUT: invalid walk input: start commit is undefined',
          );
        });
      });
    });

    describe('Given INVALID_COMMIT_NAME', () => {
      describe('When reading message', () => {
        it('Then names the argument that names no commit', () => {
          // Arrange
          const sut = invalidCommitName;

          // Act
          const result = sut('HEAD^{tree}');

          // Assert
          expect({ message: result.message, data: result.data }).toEqual({
            message: 'INVALID_COMMIT_NAME: not a valid commit name: HEAD^{tree}',
            data: { code: 'INVALID_COMMIT_NAME', name: 'HEAD^{tree}' },
          });
        });
      });
    });

    describe('Given REFSPEC_INVALID', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with raw and reason', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'REFSPEC_INVALID',
            raw: 'bad:spec:extra',
            reason: 'too many colons',
          });

          // Assert
          expect(result.message).toBe(
            'REFSPEC_INVALID: invalid refspec "bad:spec:extra": too many colons',
          );
        });
      });
    });
  });

  describe('basename helper', () => {
    describe('Given a path', () => {
      describe('When basename', () => {
        it.each([
          { path: '', expected: '', label: 'an empty string returns empty string' },
          { path: '/', expected: '/', label: "'/' returns '/' (fallback)" },
          { path: '//', expected: '//', label: "'//' returns '//' (multi-root fallback)" },
          { path: 'foo', expected: 'foo', label: "'foo' returns 'foo'" },
          { path: '/a/b/c.txt', expected: 'c.txt', label: "'/a/b/c.txt' returns 'c.txt'" },
          {
            path: 'C:\\a\\b\\c.txt',
            expected: 'c.txt',
            label: 'a Windows path returns the trailing segment',
          },
          {
            path: '/a\\b/c.txt',
            expected: 'c.txt',
            label: 'mixed separators return the trailing segment',
          },
          { path: '/a/b/', expected: 'b', label: "a trailing slash returns 'b'" },
          { path: 'C:\\a\\b\\', expected: 'b', label: "a trailing backslash returns 'b'" },
          {
            path: 'foo/',
            expected: 'foo',
            label:
              "a single-segment trailing slash returns 'foo' (no separator; kills the `i > 0` mutant where segment[0] is the last valid one)",
          },
        ])('Then $label', ({ path, expected }) => {
          // Arrange & Act
          const result = basename(path);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('dirname helper', () => {
    describe('Given a path', () => {
      describe('When dirname', () => {
        it.each([
          {
            path: 'abc',
            expected: '',
            label:
              "a slash-less path 'abc' returns '' (no parent; multi-char so the `=== -1` and `-1` mutants, which would slice off the last char to give 'ab', are distinguishable from '')",
          },
          {
            path: 'a/b/c',
            expected: 'a/b',
            label: "a nested path 'a/b/c' returns the parent 'a/b'",
          },
          {
            path: '/leaf',
            expected: '',
            label: "a root-level absolute leaf '/leaf' returns '' (slash at index 0)",
          },
        ])('Then $label', ({ path, expected }) => {
          // Arrange & Act
          const result = dirname(path);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('TsgitError.data type guard', () => {
    describe('Given AdapterError', () => {
      describe('When accessing data.code', () => {
        it('Then matches discriminated union', () => {
          // Arrange
          const result: TsgitError = fileNotFound('/x');

          // Act
          const code = result.data.code;

          // Assert
          expect(code).toBe('FILE_NOT_FOUND');
        });
      });
    });
  });

  describe('ApplicationError variants', () => {
    describe('Given RESOURCE_LOCKED', () => {
      describe('When TsgitError.message is read', () => {
        it('Then it equals the documented format', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'RESOURCE_LOCKED',
            resource: 'index',
            path: '/repo/.git/index.lock',
          });

          // Assert
          expect(result.message).toBe('RESOURCE_LOCKED: index locked: index.lock');
        });
      });
    });

    describe('Given PACK_TOO_LARGE', () => {
      describe('When TsgitError.message is read', () => {
        it('Then it equals the documented format', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'PACK_TOO_LARGE',
            objectCount: 100_000_000,
            limit: 50_000_000,
          });

          // Assert
          expect(result.message).toBe(
            'PACK_TOO_LARGE: pack contains 100000000 objects, exceeds limit 50000000',
          );
        });
      });
    });

    describe('Given PACK_ARTIFACT_MISMATCH', () => {
      describe('When TsgitError.message is read', () => {
        it('Then it names the artefact that differs in contents', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'PACK_ARTIFACT_MISMATCH',
            path: '/repo/.git/objects/pack/pack-abc.idx',
          });

          // Assert
          expect(result.message).toBe(
            'PACK_ARTIFACT_MISMATCH: existing pack artefact differs in contents: pack-abc.idx',
          );
        });
      });
    });

    describe('Given SHALLOW_FILE_MALFORMED', () => {
      describe('When TsgitError.message is read', () => {
        it('Then it equals the documented format with line number and reason', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'SHALLOW_FILE_MALFORMED',
            reason: 'bad shallow line',
            lineNumber: 3,
          });

          // Assert
          expect(result.message).toBe(
            'SHALLOW_FILE_MALFORMED: bad shallow file at line 3: bad shallow line',
          );
        });
      });
    });
  });

  describe('CommandError — mv refusals', () => {
    describe("Given mvSourceNotTracked('u.txt', 'd/u.txt')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvSourceNotTracked('u.txt' as FilePath, 'd/u.txt' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_SOURCE_NOT_TRACKED',
            source: 'u.txt',
            destination: 'd/u.txt',
          });
          expect(result.message).toBe(
            'MV_SOURCE_NOT_TRACKED: not under version control, source=u.txt, destination=d/u.txt',
          );
        });
      });
    });

    describe("Given mvBadSource('a.txt', 'z.txt')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvBadSource('a.txt' as FilePath, 'z.txt' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_BAD_SOURCE',
            source: 'a.txt',
            destination: 'z.txt',
          });
          expect(result.message).toBe('MV_BAD_SOURCE: bad source, source=a.txt, destination=z.txt');
        });
      });
    });

    describe("Given mvSourceConflicted('c', 'c2')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvSourceConflicted('c' as FilePath, 'c2' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_SOURCE_CONFLICTED',
            source: 'c',
            destination: 'c2',
          });
          expect(result.message).toBe('MV_SOURCE_CONFLICTED: conflicted, source=c, destination=c2');
        });
      });
    });

    describe("Given mvDestinationExists('a.txt', 'keep.txt')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvDestinationExists('a.txt' as FilePath, 'keep.txt' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_DESTINATION_EXISTS',
            source: 'a.txt',
            destination: 'keep.txt',
          });
          expect(result.message).toBe(
            'MV_DESTINATION_EXISTS: destination exists, source=a.txt, destination=keep.txt',
          );
        });
      });
    });

    describe("Given mvDestinationBeyondSymlink('dir/a', 'lnk/x/a')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvDestinationBeyondSymlink('dir/a' as FilePath, 'lnk/x/a' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_DESTINATION_BEYOND_SYMLINK',
            source: 'dir/a',
            destination: 'lnk/x/a',
          });
          expect(result.message).toBe(
            'MV_DESTINATION_BEYOND_SYMLINK: destination is beyond a symbolic link, source=dir/a, destination=lnk/x/a',
          );
        });
      });
    });

    describe("Given mvSourceDirectoryEmpty('ud', 'z')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvSourceDirectoryEmpty('ud' as FilePath, 'z' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_SOURCE_DIRECTORY_EMPTY',
            source: 'ud',
            destination: 'z',
          });
          expect(result.message).toBe(
            'MV_SOURCE_DIRECTORY_EMPTY: source directory is empty, source=ud, destination=z',
          );
        });
      });
    });

    describe("Given mvIntoSelf('a.txt', 'a.txt')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvIntoSelf('a.txt' as FilePath, 'a.txt' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_INTO_SELF',
            source: 'a.txt',
            destination: 'a.txt',
          });
          expect(result.message).toBe(
            'MV_INTO_SELF: can not move directory into itself, source=a.txt, destination=a.txt',
          );
        });
      });
    });

    describe("Given mvDestinationNotDirectory('a.txt', 'nope.txt')", () => {
      describe('When checking data and message', () => {
        it('Then the message names the destination and omits the source=…,destination=… suffix', () => {
          // Arrange & Act
          const result = mvDestinationNotDirectory('a.txt' as FilePath, 'nope.txt' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_DESTINATION_NOT_DIRECTORY',
            source: 'a.txt',
            destination: 'nope.txt',
          });
          expect(result.message).toBe(
            "MV_DESTINATION_NOT_DIRECTORY: destination 'nope.txt' is not a directory, source=a.txt",
          );
        });
      });
    });

    describe("Given mvDestinationDirectoryMissing('a.txt', 'missing/')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvDestinationDirectoryMissing('a.txt' as FilePath, 'missing/' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_DESTINATION_DIRECTORY_MISSING',
            source: 'a.txt',
            destination: 'missing/',
          });
          expect(result.message).toBe(
            'MV_DESTINATION_DIRECTORY_MISSING: destination directory does not exist, source=a.txt, destination=missing/',
          );
        });
      });
    });

    describe("Given mvMultipleSourcesSameTarget('a.txt', 'd/a.txt')", () => {
      describe('When checking data and message', () => {
        it('Then code/source/destination and the faithful message render', () => {
          // Arrange & Act
          const result = mvMultipleSourcesSameTarget('a.txt' as FilePath, 'd/a.txt' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_MULTIPLE_SOURCES_SAME_TARGET',
            source: 'a.txt',
            destination: 'd/a.txt',
          });
          expect(result.message).toBe(
            'MV_MULTIPLE_SOURCES_SAME_TARGET: multiple sources for the same target, source=a.txt, destination=d/a.txt',
          );
        });
      });
    });

    describe("Given mvOverlappingSources('a/b', 'a')", () => {
      describe('When checking data and message', () => {
        it('Then code/child/parent and the faithful message render', () => {
          // Arrange & Act
          const result = mvOverlappingSources('a/b' as FilePath, 'a' as FilePath);

          // Assert
          expect(result.data).toEqual({
            code: 'MV_OVERLAPPING_SOURCES',
            child: 'a/b',
            parent: 'a',
          });
          expect(result.message).toBe(
            "MV_OVERLAPPING_SOURCES: cannot move both 'a/b' and its parent directory 'a'",
          );
        });
      });
    });
  });

  describe('extractDetail exhaustive guard', () => {
    describe('Given TsgitError with unknown code bypassing the type system', () => {
      describe('When reading message', () => {
        it('Then default branch stringifies the data', () => {
          // Arrange — craft an invalid data shape to exercise the exhaustive never-case.
          const bogus = { code: 'BOGUS_UNKNOWN_CODE' } as unknown as TsgitErrorData;

          // Act
          const result = new TsgitErrorClass(bogus);

          // Assert
          expect(result.message).toContain('BOGUS_UNKNOWN_CODE');
          expect(result.message).toContain('[object Object]');
        });
      });
    });
  });

  describe('extractDetail message formatting — size caps, config and submodule', () => {
    describe('Given GITATTRIBUTES_FILE_TOO_LARGE', () => {
      describe('When reading message', () => {
        it('Then equals the documented format with basename, size and limit', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'GITATTRIBUTES_FILE_TOO_LARGE',
            path: 'sub/.gitattributes' as FilePath,
            size: 5000,
            limit: 1024,
          });

          // Assert — its own message, never the sparse-checkout case it precedes.
          expect(result.message).toBe(
            'GITATTRIBUTES_FILE_TOO_LARGE: .gitattributes too large: .gitattributes size=5000 limit=1024',
          );
        });
      });
    });

    describe('Given CONFIG_PARSE_ERROR without a source file', () => {
      describe('When reading message', () => {
        it('Then equals the bare "bad config line N" format', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'CONFIG_PARSE_ERROR', line: 5 });

          // Assert
          expect(result.message).toBe('CONFIG_PARSE_ERROR: bad config line 5');
        });
      });
    });

    describe('Given CONFIG_PARSE_ERROR with a source file', () => {
      describe('When reading message', () => {
        it('Then equals the "bad config line N in file F" format', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'CONFIG_PARSE_ERROR',
            line: 7,
            source: '/repo/.git/config',
          });

          // Assert
          expect(result.message).toBe(
            'CONFIG_PARSE_ERROR: bad config line 7 in file /repo/.git/config',
          );
        });
      });
    });

    describe('Given CONFIG_INVALID_ENUM_VALUE', () => {
      describe('When reading message', () => {
        it("Then equals the \"invalid value for 'key': 'value' in file F at line N\" format", () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'CONFIG_INVALID_ENUM_VALUE',
            key: 'extensions.objectformat',
            source: '/repo/.git/config',
            value: 'SHA256',
            line: 9,
          });

          // Assert
          expect(result.message).toBe(
            "CONFIG_INVALID_ENUM_VALUE: invalid value for 'extensions.objectformat': 'SHA256' in file /repo/.git/config at line 9",
          );
        });
      });
    });

    describe('Given CONFIG_INVALID_FILE', () => {
      describe('When reading message', () => {
        it('Then names the invalid section and the config file', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'CONFIG_INVALID_FILE',
            sectionName: 'foo.bar',
            source: '/repo/.git/config',
          });

          // Assert
          expect(result.message).toBe(
            "CONFIG_INVALID_FILE: invalid section name 'foo.bar' in config file /repo/.git/config",
          );
        });
      });
    });

    describe('Given RELATIVE_URL_UNRESOLVABLE', () => {
      describe('When reading message', () => {
        it('Then quotes the base url that cannot be reduced further', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'RELATIVE_URL_UNRESOLVABLE', url: '../base' });

          // Assert
          expect(result.message).toBe(
            "RELATIVE_URL_UNRESOLVABLE: cannot strip one component off url '../base'",
          );
        });
      });
    });

    describe('Given SUBMODULE_HAS_MODIFICATIONS', () => {
      describe('When reading message', () => {
        it('Then names the submodule work tree with local modifications', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'SUBMODULE_HAS_MODIFICATIONS',
            path: 'libs/sub',
          });

          // Assert — its own message, never the SUBMODULE_PATH_EXISTS case it precedes.
          expect(result.message).toBe(
            "SUBMODULE_HAS_MODIFICATIONS: submodule work tree 'libs/sub' contains local modifications",
          );
        });
      });
    });

    describe('Given SUBMODULE_PATH_EXISTS', () => {
      describe('When reading message', () => {
        it('Then states the path already exists in the index', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'SUBMODULE_PATH_EXISTS', path: 'libs/sub' });

          // Assert — the " in the index" suffix distinguishes it from WORKTREE_PATH_EXISTS.
          expect(result.message).toBe(
            "SUBMODULE_PATH_EXISTS: 'libs/sub' already exists in the index",
          );
        });
      });
    });

    describe('Given SUBMODULE_OBJECT_FORMAT_MISMATCH', () => {
      describe('When reading message', () => {
        it('Then names both algorithms, so a caller can tell which side is which', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'SUBMODULE_OBJECT_FORMAT_MISMATCH',
            local: 'sha1',
            remote: 'sha256',
          });

          // Assert — the superproject's algorithm is `local`, the submodule
          // source's is `remote`; a message naming only one would leave the
          // caller unable to say which end to change.
          expect(result.message).toBe(
            'SUBMODULE_OBJECT_FORMAT_MISMATCH: cannot add a submodule of a different hash algorithm: local sha1, remote sha256',
          );
        });
      });
    });
  });

  describe('extractDetail message formatting — worktree refusals', () => {
    describe('Given WORKTREE_PATH_EXISTS', () => {
      describe('When reading message', () => {
        it('Then states the path already exists', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'WORKTREE_PATH_EXISTS', path: 'wt/feature' });

          // Assert — bare "already exists", without SUBMODULE_PATH_EXISTS's " in the index" suffix.
          expect(result.message).toBe("WORKTREE_PATH_EXISTS: 'wt/feature' already exists");
        });
      });
    });

    describe('Given BRANCH_CHECKED_OUT', () => {
      describe('When reading message', () => {
        it('Then names the branch and the worktree already using it', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'BRANCH_CHECKED_OUT',
            branch: 'refs/heads/feature',
            path: 'wt/feature',
            hold: 'checkout',
          });

          // Assert — its own message, never the WORKTREE_LOCKED case it precedes.
          expect(result.message).toBe(
            "BRANCH_CHECKED_OUT: 'refs/heads/feature' is already used by worktree at 'wt/feature'",
          );
        });
      });
    });

    describe('Given WORKTREE_LOCKED', () => {
      describe('When reading message', () => {
        it('Then states the working tree is locked', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'WORKTREE_LOCKED',
            path: 'wt/feature',
            reason: 'in use',
          });

          // Assert — its own message, never the WORKTREE_DIRTY case it precedes.
          expect(result.message).toBe("WORKTREE_LOCKED: working tree 'wt/feature' is locked");
        });
      });
    });

    describe('Given WORKTREE_DIRTY', () => {
      describe('When reading message', () => {
        it('Then states the working tree has modified or untracked files', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'WORKTREE_DIRTY', path: 'wt/feature' });

          // Assert — its own message, never the NOT_A_WORKTREE case it precedes.
          expect(result.message).toBe(
            "WORKTREE_DIRTY: 'wt/feature' contains modified or untracked files, use --force to delete it",
          );
        });
      });
    });

    describe('Given NOT_A_WORKTREE', () => {
      describe('When reading message', () => {
        it('Then states the path is not a working tree', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'NOT_A_WORKTREE', path: 'wt/feature' });

          // Assert
          expect(result.message).toBe("NOT_A_WORKTREE: 'wt/feature' is not a working tree");
        });
      });
    });

    describe('Given GITFILE_INVALID_FORMAT', () => {
      describe('When reading message', () => {
        it('Then states the gitfile format is invalid and names the path', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({
            code: 'GITFILE_INVALID_FORMAT',
            path: 'wt/.git',
          });

          // Assert — its own message, never the GITFILE_NO_PATH case it precedes.
          expect(result.message).toBe('GITFILE_INVALID_FORMAT: invalid gitfile format: wt/.git');
        });
      });
    });

    describe('Given GITFILE_NO_PATH', () => {
      describe('When reading message', () => {
        it('Then states there is no path in the gitfile', () => {
          // Arrange & Act
          const result = new TsgitErrorClass({ code: 'GITFILE_NO_PATH', path: 'wt/.git' });

          // Assert
          expect(result.message).toBe('GITFILE_NO_PATH: no path in gitfile: wt/.git');
        });
      });
    });
  });

  describe("Given pathNotInTree('HEAD', 'missing.txt')", () => {
    describe('When reading .message', () => {
      it('Then names the path and the rev', () => {
        // Arrange & Act
        const result = pathNotInTree('HEAD', 'missing.txt');

        // Assert
        expect(result.message).toContain("path 'missing.txt' does not exist in 'HEAD'");
      });
    });
  });

  describe("Given worktreeFileAbsent('f.txt')", () => {
    describe('When reading .message', () => {
      it('Then names the unreadable working-tree file', () => {
        // Arrange & Act
        const result = worktreeFileAbsent('f.txt');

        // Assert
        expect(result.message).toContain("cannot read working-tree file 'f.txt'");
      });
    });
  });

  describe('Given noPromisorRemote()', () => {
    describe('When reading .message', () => {
      it('Then explains the missing promisor remote', () => {
        // Arrange & Act
        const result = noPromisorRemote();

        // Assert
        expect(result.message).toContain(
          'no promisor remote configured; this repository is not a partial clone',
        );
      });
    });
  });

  describe("Given invalidFilterSpec('blob:none', 'unsupported')", () => {
    describe('When reading .message', () => {
      it('Then quotes the spec and reason', () => {
        // Arrange & Act
        const result = invalidFilterSpec('blob:none', 'unsupported');

        // Assert
        expect(result.message).toContain('invalid object filter "blob:none": unsupported');
      });
    });
  });

  describe('Given remoteFilterUnsupported()', () => {
    describe('When reading .message', () => {
      it('Then states the remote lacks filtering', () => {
        // Arrange & Act
        const result = remoteFilterUnsupported();

        // Assert
        expect(result.message).toContain('remote does not support partial-clone object filtering');
      });
    });
  });

  describe("Given snapshotRequired('index changed')", () => {
    describe('When reading .message', () => {
      it('Then includes the reason', () => {
        // Arrange & Act
        const result = snapshotRequired('index changed');

        // Assert
        expect(result.message).toContain('snapshot required: index changed');
      });
    });
  });

  describe('Given workdirRace with observed and current working-tree stats', () => {
    describe('When reading .message', () => {
      it('Then reports both observed and current stats', () => {
        // Arrange
        const observed = { mode: 0o100644, size: 2, mtimeMs: 1 } as unknown as WorkdirStat;
        const current = { mode: 0o100644, size: 4, mtimeMs: 3 } as unknown as WorkdirStat;

        // Act
        const result = workdirRace('a.txt', observed, current);

        // Assert
        expect(result.message).toContain(
          'working-tree changed under us at a.txt (observed mtime=1 size=2, current mtime=3 size=4)',
        );
      });
    });
  });

  describe("Given orderInvariantViolation('row-a', 'row-b')", () => {
    describe('When reading .message', () => {
      it('Then names both rows in order', () => {
        // Arrange & Act
        const result = orderInvariantViolation('row-a', 'row-b');

        // Assert
        expect(result.message).toContain('row order broken: row-a followed by row-b');
      });
    });
  });

  describe('Given ambiguousOidPrefix with a prefix and a candidate list', () => {
    describe('When reading .message', () => {
      it('Then reports the prefix and candidate count', () => {
        // Arrange
        const candidates: ReadonlyArray<AmbiguousCandidate> = [
          { id: '1' as ObjectId, type: 'blob' },
          { id: '2' as ObjectId, type: 'tree' },
        ];

        // Act
        const result = ambiguousOidPrefix('abc', candidates);

        // Assert
        expect(result.message).toContain('short object id abc is ambiguous (2 candidates)');
      });
    });
  });

  describe("Given invalidSequencerTodo('bad line')", () => {
    describe('When reading .message', () => {
      it('Then includes the reason', () => {
        // Arrange & Act
        const result = invalidSequencerTodo('bad line');

        // Assert
        expect(result.message).toContain('invalid sequencer todo: bad line');
      });
    });
  });
});

describe('branch tracking refusals', () => {
  describe.each([
    {
      label: 'upstreamNotBranch',
      build: () => upstreamNotBranch('t'),
      data: { code: 'UPSTREAM_NOT_BRANCH', startPoint: 't' },
      message:
        "UPSTREAM_NOT_BRANCH: cannot set up tracking information; starting point 't' is not a branch",
    },
    {
      label: 'upstreamMissing',
      build: () => upstreamMissing('absent'),
      data: { code: 'UPSTREAM_MISSING', startPoint: 'absent' },
      message: "UPSTREAM_MISSING: the requested upstream branch 'absent' does not exist",
    },
    {
      label: 'trackingAmbiguous',
      build: () => trackingAmbiguous('refs/remotes/o/m' as never, ['o', 'p']),
      data: { code: 'TRACKING_AMBIGUOUS', ref: 'refs/remotes/o/m', remotes: ['o', 'p'] },
      message: "TRACKING_AMBIGUOUS: not tracking: ambiguous information for ref 'refs/remotes/o/m'",
    },
    {
      label: 'trackingInheritRebaseMultiple',
      build: () => trackingInheritRebaseMultiple(['refs/heads/a', 'refs/heads/b'] as never),
      data: { code: 'TRACKING_INHERIT_REBASE_MULTIPLE', merges: ['refs/heads/a', 'refs/heads/b'] },
      message:
        'TRACKING_INHERIT_REBASE_MULTIPLE: cannot inherit upstream tracking configuration of multiple refs when rebasing is requested',
    },
  ])('Given $label', ({ build, data, message }) => {
    describe('When accessing .data and .message', () => {
      it("Then they carry git's refusal", () => {
        // Arrange & Act
        const result = build();

        // Assert
        expect(result.data).toEqual(data);
        expect(result.message).toBe(message);
      });
    });
  });
});

describe('textconvFailed error', () => {
  describe('Given textconvFailed for a driver that exited non-zero', () => {
    describe('When accessing .data and .message', () => {
      it('Then data carries the command and exit code and the message names both', () => {
        // Arrange & Act
        const result = textconvFailed('false', 1);

        // Assert
        expect(result.data).toEqual({ code: 'TEXTCONV_FAILED', command: 'false', exitCode: 1 });
        expect(result.message).toBe("TEXTCONV_FAILED: textconv command 'false' failed (exit 1)");
      });
    });
  });

  describe('Given textconvFailed for a driver that could not run', () => {
    describe('When accessing .data and .message', () => {
      it('Then data omits exitCode and the message names no exit', () => {
        // Arrange & Act
        const result = textconvFailed('');

        // Assert
        expect(result.data).toEqual({ code: 'TEXTCONV_FAILED', command: '' });
        expect(result.message).toBe("TEXTCONV_FAILED: textconv command '' failed");
      });
    });
  });
});

describe('cleanFilterFailed error', () => {
  describe('Given cleanFilterFailed factory with path, filter name and exitCode', () => {
    describe('When accessing .data', () => {
      it('Then data carries code CLEAN_FILTER_FAILED, path, filter, exitCode', () => {
        // Arrange & Act
        const result = cleanFilterFailed('src/file.bin' as never, 'lfs', 1);

        // Assert
        expect(result.data.code).toBe('CLEAN_FILTER_FAILED');
        expect(result.data.code === 'CLEAN_FILTER_FAILED' && result.data.path).toBe('src/file.bin');
        expect(result.data.code === 'CLEAN_FILTER_FAILED' && result.data.filter).toBe('lfs');
        expect(result.data.code === 'CLEAN_FILTER_FAILED' && result.data.exitCode).toBe(1);
      });
    });
  });

  describe('Given cleanFilterFailed for a driver that ran no command', () => {
    describe('When accessing .data and .message', () => {
      it('Then data omits exitCode and the message names no exit', () => {
        // Arrange & Act
        const result = cleanFilterFailed('dir/file.dat' as never, 'd');

        // Assert
        expect(result.data).toEqual({
          code: 'CLEAN_FILTER_FAILED',
          path: 'dir/file.dat',
          filter: 'd',
        });
        expect(result.message).toBe("CLEAN_FILTER_FAILED: clean filter 'd' failed for file.dat");
      });
    });
  });

  describe('Given cleanFilterFailed with exitCode 128', () => {
    describe('When accessing .data.exitCode', () => {
      it('Then exitCode is preserved as 128', () => {
        // Arrange & Act
        const result = cleanFilterFailed('blob.dat' as never, 'myfilter', 128);

        // Assert
        expect(result.data.code).toBe('CLEAN_FILTER_FAILED');
        expect(result.data.code === 'CLEAN_FILTER_FAILED' && result.data.exitCode).toBe(128);
      });
    });
  });

  describe('Given cleanFilterFailed factory', () => {
    describe('When reading .message', () => {
      it('Then message contains filter name, file basename and exitCode', () => {
        // Arrange & Act
        const result = cleanFilterFailed('repo/assets/photo.png' as never, 'lfs-clean', 2);

        // Assert
        expect(result.message).toContain('lfs-clean');
        expect(result.message).toContain('photo.png');
        expect(result.message).toContain('2');
      });
    });
  });

  describe('Given cleanFilterFailed factory and its message prefix', () => {
    describe('When reading .message prefix', () => {
      it('Then message starts with "clean filter" (not "smudge filter" via case fall-through)', () => {
        // Arrange & Act
        const result = cleanFilterFailed('dir/file.dat' as never, 'myfilter', 3);

        // Assert — the CLEAN_FILTER_FAILED case must return its own message, not fall through
        // to the SMUDGE_FILTER_FAILED case which starts with "smudge filter".
        expect(result.message).toMatch(/^CLEAN_FILTER_FAILED: clean filter /);
      });
    });
  });
});

describe('filterUnsupportedCapability error', () => {
  describe('Given the command and the capability it advertised', () => {
    describe('When the error is built', () => {
      it('Then its data and message name both, as git dies with them', () => {
        // Arrange
        const sut = filterUnsupportedCapability;

        // Act
        const result = sut('node filter.cjs', 'bogus');

        // Assert
        expect(result.data).toEqual({
          code: 'FILTER_UNSUPPORTED_CAPABILITY',
          command: 'node filter.cjs',
          capability: 'bogus',
        });
        expect(result.message).toBe(
          "FILTER_UNSUPPORTED_CAPABILITY: subprocess 'node filter.cjs' requested unsupported capability 'bogus'",
        );
      });
    });
  });
});

describe('smudgeFilterFailed error', () => {
  describe('Given smudgeFilterFailed factory with path, filter name and exitCode', () => {
    describe('When accessing .data', () => {
      it('Then data carries code SMUDGE_FILTER_FAILED, path, filter, exitCode', () => {
        // Arrange & Act
        const result = smudgeFilterFailed('src/file.bin' as never, 'lfs', 1);

        // Assert
        expect(result.data.code).toBe('SMUDGE_FILTER_FAILED');
        expect(result.data.code === 'SMUDGE_FILTER_FAILED' && result.data.path).toBe(
          'src/file.bin',
        );
        expect(result.data.code === 'SMUDGE_FILTER_FAILED' && result.data.filter).toBe('lfs');
        expect(result.data.code === 'SMUDGE_FILTER_FAILED' && result.data.exitCode).toBe(1);
      });
    });
  });

  describe('Given smudgeFilterFailed with exitCode 128', () => {
    describe('When accessing .data.exitCode', () => {
      it('Then exitCode is preserved as 128', () => {
        // Arrange & Act
        const result = smudgeFilterFailed('blob.dat' as never, 'myfilter', 128);

        // Assert
        expect(result.data.code).toBe('SMUDGE_FILTER_FAILED');
        expect(result.data.code === 'SMUDGE_FILTER_FAILED' && result.data.exitCode).toBe(128);
      });
    });
  });

  describe('Given smudgeFilterFailed factory', () => {
    describe('When reading .message', () => {
      it('Then message contains filter name, file basename and exitCode', () => {
        // Arrange & Act
        const result = smudgeFilterFailed('repo/assets/photo.png' as never, 'lfs-smudge', 2);

        // Assert
        expect(result.message).toContain('lfs-smudge');
        expect(result.message).toContain('photo.png');
        expect(result.message).toContain('2');
      });
    });
  });
});

describe('signingFailed error', () => {
  describe('Given signingFailed factory with reason "signer-failed" and format "openpgp"', () => {
    describe('When reading .message', () => {
      it('Then message contains the reason and the format', () => {
        // Arrange & Act
        const result = signerFailed('openpgp', '');

        // Assert
        expect(result.message).toContain('signer-failed');
        expect(result.message).toContain('openpgp');
      });
    });
  });

  describe('Given signingFailed factory with reason "off-node" and no format', () => {
    describe('When reading .message', () => {
      it('Then message contains the reason and omits any format suffix', () => {
        // Arrange & Act
        const result = signingFailed('off-node');

        // Assert
        expect(result.message).toContain('off-node');
        expect(result.message).not.toContain('format=');
      });
    });
  });

  describe('Given signingFailed factory with no format argument', () => {
    describe('When reading the verbatim .message', () => {
      it('Then nothing is injected between the reason and the closing paren', () => {
        // Arrange & Act
        const result = signingFailed('off-node');

        // Assert — the ternary's empty else-branch contributes no characters.
        expect(result.message).toBe('SIGNING_FAILED: gpg failed to sign the data (off-node)');
      });
    });
  });

  describe('Given signingFailed factory', () => {
    describe('When reading .message prefix', () => {
      it('Then message starts with "gpg failed to sign the data" (not a fall-through case)', () => {
        // Arrange & Act
        const result = signingFailed('unsupported-format', 'x509');

        // Assert
        expect(result.message).toMatch(/^SIGNING_FAILED: gpg failed to sign the data \(/);
      });
    });
  });
});

describe('atomicPushUnsupported error', () => {
  describe('Given atomicPushUnsupported factory with a remote name', () => {
    describe('When reading .message', () => {
      it('Then message states the receiving end does not support --atomic push', () => {
        // Arrange & Act
        const result = atomicPushUnsupported('origin');

        // Assert
        expect(result.message).toBe(
          'ATOMIC_PUSH_UNSUPPORTED: the receiving end does not support --atomic push',
        );
      });
    });
  });
});

describe('signedPushUnsupported error', () => {
  describe('Given signedPushUnsupported factory with a remote name', () => {
    describe('When reading .message', () => {
      it('Then message states the receiving end does not support --signed push', () => {
        // Arrange & Act
        const result = signedPushUnsupported('origin');

        // Assert
        expect(result.message).toBe(
          'SIGNED_PUSH_UNSUPPORTED: the receiving end does not support --signed push',
        );
      });
    });
  });
});

describe('pushDetachedNoRefspec error', () => {
  describe('Given pushDetachedNoRefspec factory', () => {
    describe('When reading .message', () => {
      it('Then message states HEAD is not currently on a branch', () => {
        // Arrange
        const sut = pushDetachedNoRefspec;

        // Act
        const result = sut();

        // Assert
        expect(result.message).toBe('PUSH_DETACHED_NO_REFSPEC: you are not currently on a branch');
      });
    });
  });
});

describe('pushRemoteNotUpstream error', () => {
  describe('Given pushRemoteNotUpstream factory', () => {
    describe('When reading .message', () => {
      it('Then message names the remote and the branch', () => {
        // Arrange & Act
        const result = pushRemoteNotUpstream('pushdef', 'refs/heads/main' as RefName);

        // Assert
        expect(result.message).toBe(
          "PUSH_REMOTE_NOT_UPSTREAM: you are pushing to remote 'pushdef', which is not the upstream of your current branch 'refs/heads/main'",
        );
      });
    });
  });
});

describe('pushUpstreamNameMismatch error', () => {
  describe('Given pushUpstreamNameMismatch factory', () => {
    describe('When reading .message', () => {
      it('Then message states the upstream name does not match the branch name', () => {
        // Arrange & Act
        const result = pushUpstreamNameMismatch(
          'refs/heads/main' as RefName,
          'refs/heads/other' as RefName,
        );

        // Assert
        expect(result.message).toBe(
          'PUSH_UPSTREAM_NAME_MISMATCH: the upstream branch of your current branch does not match the name of your current branch',
        );
      });
    });
  });
});

describe('pushDefaultNothing error', () => {
  describe('Given pushDefaultNothing factory', () => {
    describe('When reading .message', () => {
      it('Then message states push.default is "nothing"', () => {
        // Arrange & Act
        const result = pushDefaultNothing();

        // Assert
        expect(result.message).toBe(
          'PUSH_DEFAULT_NOTHING: you didn\'t specify any refspecs to push, and push.default is "nothing"',
        );
      });
    });
  });
});

describe('invalidPushDefault error', () => {
  describe('Given invalidPushDefault factory', () => {
    describe('When reading .message', () => {
      it('Then message names the bad config variable, file, and line', () => {
        // Arrange & Act
        const result = invalidPushDefault('bogus', '/abs/.git/config', 9);

        // Assert
        expect(result.message).toBe(
          "INVALID_PUSH_DEFAULT: bad config variable 'push.default' in file '/abs/.git/config' at line 9",
        );
      });
    });
  });
});

describe('grepLineTooLong error', () => {
  describe('Given grepLineTooLong factory', () => {
    describe('When reading .message', () => {
      it('Then message names the offending length and the decode limit', () => {
        // Arrange & Act
        const result = grepLineTooLong(536_870_889, 536_870_888);

        // Assert
        expect(result.message).toBe(
          'GREP_LINE_TOO_LONG: grep line too long to decode: 536870889 bytes exceeds the 536870888-byte limit',
        );
      });
    });
  });
});

describe('formatPlaceholderUnsupported error', () => {
  describe('Given a placeholder git does not support in this command', () => {
    describe('When reading .message', () => {
      it('Then message is git fatal line for it', () => {
        // Arrange & Act
        const result = formatPlaceholderUnsupported('%(total)');

        // Assert
        expect(result.message).toBe(
          'FORMAT_PLACEHOLDER_UNSUPPORTED: %(total) is not supported by this command',
        );
      });
    });
  });

  describe('Given an unparsable colour placeholder', () => {
    describe('When reading .message', () => {
      it('Then message is git pretty-format parse failure', () => {
        // Arrange & Act
        const result = formatPlaceholderUnsupported('%C');

        // Assert
        expect(result.message).toBe(
          'FORMAT_PLACEHOLDER_UNSUPPORTED: unable to parse --pretty format',
        );
      });
    });
  });
});

describe('timestampOutOfRange error', () => {
  describe.each([
    [
      'a zone that reaches before the epoch',
      'before-epoch' as const,
      75n,
      -75,
      'TIMESTAMP_OUT_OF_RANGE: Timestamp before Unix epoch: 75 -075',
    ],
    [
      'a four-digit negative zone',
      'before-epoch' as const,
      0n,
      -9999,
      'TIMESTAMP_OUT_OF_RANGE: Timestamp before Unix epoch: 0 -9999',
    ],
    [
      'a shifted instant beyond the calendar',
      'too-large' as const,
      9223372036854781207n,
      130,
      'TIMESTAMP_OUT_OF_RANGE: Timestamp too large for this system: 9223372036854781207',
    ],
  ])('Given %s', (_title, reason, timestamp, zone, expected) => {
    describe('When reading .message', () => {
      it('Then message is the line git dies with', () => {
        // Arrange
        const sut = timestampOutOfRange;

        // Act
        const result = sut(reason, timestamp, zone);

        // Assert
        expect(result.message).toBe(expected);
      });
    });
  });
});

describe('pushRefspecUnmatched error', () => {
  describe('Given pushRefspecUnmatched factory with a url', () => {
    describe('When reading .message', () => {
      it("Then message is git's failed-to-push line naming the url", () => {
        // Arrange
        const sut = pushRefspecUnmatched;

        // Act
        const result = sut('https://example.com/r.git', [
          { dst: 'nope', reason: 'remote-ref-missing' },
        ]);

        // Assert
        expect(result.message).toBe(
          "PUSH_REFSPEC_UNMATCHED: failed to push some refs to 'https://example.com/r.git'",
        );
      });
    });
  });
});

describe('pushSourceUnmatched error', () => {
  describe('Given pushSourceUnmatched factory with a url', () => {
    describe('When reading .message', () => {
      it("Then message is git's failed-to-push line naming the url", () => {
        // Arrange
        const sut = pushSourceUnmatched;

        // Act
        const result = sut('https://example.com/r.git', [{ src: 'nope', reason: 'no-match' }]);

        // Assert
        expect(result.message).toBe(
          "PUSH_SRC_REFSPEC_UNMATCHED: failed to push some refs to 'https://example.com/r.git'",
        );
      });
    });
  });
});

describe('pushNoRefsInCommon error', () => {
  describe('Given pushNoRefsInCommon factory with a url', () => {
    describe('When reading .message', () => {
      it("Then message is git's failed-to-push line naming the url", () => {
        // Arrange
        const sut = pushNoRefsInCommon;

        // Act
        const result = sut('https://example.com/r.git');

        // Assert
        expect(result.message).toBe(
          "PUSH_NO_REFS_IN_COMMON: failed to push some refs to 'https://example.com/r.git'",
        );
      });
    });
  });
});

describe('remoteRefNotFound error', () => {
  describe('Given a remote ref name', () => {
    describe('When reading .message', () => {
      it("Then message is git's couldn't-find-remote-ref line", () => {
        // Arrange
        const sut = remoteRefNotFound;

        // Act
        const result = sut('nope');

        // Assert
        expect(result.message).toBe("REMOTE_REF_NOT_FOUND: couldn't find remote ref nope");
      });
    });
  });
});

describe('pullNoMergeCandidates error', () => {
  describe.each([
    {
      reason: 'refspec-unmatched',
      ref: undefined,
      expected: 'There are no candidates for merging among the refs that you just fetched.',
    },
    {
      reason: 'not-default-remote',
      ref: undefined,
      expected: "You asked to pull from the remote 'origin', but did not specify a branch.",
    },
    {
      reason: 'merge-ref-not-fetched',
      ref: 'refs/heads/nope',
      expected:
        "Your configuration specifies to merge with the ref 'refs/heads/nope' from the remote, but no such ref was fetched.",
    },
  ] as const)('Given the $reason reason', ({ reason, ref, expected }) => {
    describe('When reading .message and .data', () => {
      it("Then they carry git's diagnosis", () => {
        // Arrange
        const sut = pullNoMergeCandidates;

        // Act
        const result = sut(reason, 'origin', ref);

        // Assert
        expect(result.message).toBe(`PULL_NO_MERGE_CANDIDATES: ${expected}`);
        expect(result.data).toEqual(
          ref === undefined
            ? { code: 'PULL_NO_MERGE_CANDIDATES', reason, remote: 'origin' }
            : { code: 'PULL_NO_MERGE_CANDIDATES', reason, remote: 'origin', ref },
        );
      });
    });
  });
});

describe('fetchRefspecConflict error', () => {
  describe.each([
    {
      reason: 'cannot-fetch-both',
      expected: 'Cannot fetch both refs/heads/a and refs/heads/b to refs/remotes/o/x',
    },
    {
      reason: 'tracks-both',
      expected: 'refs/remotes/o/x tracks both refs/heads/a and refs/heads/b',
    },
  ] as const)('Given the $reason reason', ({ reason, expected }) => {
    describe('When reading .message', () => {
      it("Then it is git's ref_remove_duplicates line", () => {
        // Arrange
        const sut = fetchRefspecConflict;

        // Act
        const result = sut(reason, 'refs/remotes/o/x', ['refs/heads/a', 'refs/heads/b']);

        // Assert
        expect(result.message).toBe(`FETCH_REFSPEC_CONFLICT: ${expected}`);
      });
    });
  });
});

describe('fetchRejected error', () => {
  describe('Given two ref updates a fetch refused', () => {
    describe('When reading .message and .data', () => {
      it('Then they name the remote and carry each rejected update', () => {
        // Arrange
        const sut = fetchRejected;
        const rejected = [
          {
            name: 'refs/remotes/origin/main' as RefName,
            oldId: 'a'.repeat(40) as ObjectId,
            newId: 'b'.repeat(40) as ObjectId,
            rejection: 'non-fast-forward' as const,
          },
          {
            name: 'refs/tags/v1' as RefName,
            oldId: 'c'.repeat(40) as ObjectId,
            newId: 'd'.repeat(40) as ObjectId,
            rejection: 'would-clobber-existing-tag' as const,
          },
        ];

        // Act
        const result = sut('origin', rejected);

        // Assert
        expect(result.message).toBe(
          'FETCH_REJECTED: fetch from origin rejected refs/remotes/origin/main (non-fast-forward), refs/tags/v1 (would-clobber-existing-tag)',
        );
        expect(result.data).toEqual({ code: 'FETCH_REJECTED', remote: 'origin', rejected });
      });
    });
  });
});
