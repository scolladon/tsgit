import { describe, expect, it } from 'vitest';

import {
  adapterUnavailable,
  ambiguousOption,
  atomicPushUnsupported,
  authorUnconfigured,
  badBranchMergeOptions,
  badObject,
  blameNonCommit,
  blockedHost,
  branchExists,
  branchNotFound,
  bundleBadHeader,
  bundleEmpty,
  bundleReadFailed,
  type CommandError,
  cannotDescribe,
  checkoutDetachPathArgument,
  checkoutOverwriteDirty,
  checkoutPathOrTrackingBranch,
  checkoutRemoteBranchAmbiguous,
  cherryPickMergeNoMainline,
  commitParseFailed,
  configBadBooleanLiteral,
  configBadBooleanValue,
  configBadNumericValue,
  configBadZlibLevel,
  configKeyInvalid,
  configMissingValue,
  configMultipleValues,
  configNegativeLength,
  configScopeNotAvailable,
  configSectionNotFound,
  configSystemPathUnresolved,
  configUnknownNegotiationAlgorithm,
  configUnknownValue,
  configValueInvalid,
  describeNeitherCommitNorBlob,
  emptyCommitMessage,
  emptyPathspec,
  envBadBooleanValue,
  eolRoundTripUnsafe,
  fastForwardMultipleBranches,
  formatPlaceholderUnsupported,
  fsckCannotDemote,
  fsckUnknownMsgId,
  gitignoreFileTooLarge,
  grepLineTooLong,
  hookFailed,
  invalidOption,
  invalidPath,
  invalidPushDefault,
  invalidRevisionRange,
  invalidSymmetricRange,
  invalidUrl,
  MAX_BUNDLE_DETAIL_IN_ERROR,
  MAX_HOOK_STDERR_IN_ERROR,
  maxRefspecsExceeded,
  mergeHasConflicts,
  needTwoCommitRanges,
  noAnnotatedNames,
  noExactMatch,
  noInitialCommit,
  noNames,
  nonFastForward,
  noOperationInProgress,
  noReachableNames,
  notesAlreadyExist,
  notesObjectHasNone,
  notesRefOutside,
  nothingToCommit,
  noUpstreamConfigured,
  objectFormatConflict,
  octopusMergeFailed,
  operationInProgress,
  pathspecBeyondSymlink,
  pathspecNoMatch,
  pathspecOutsideRepo,
  pullDivergentBranches,
  pullEmptyHeadMultipleBranches,
  pullRebaseMultipleBranches,
  pullRebaseUnbornIndex,
  pushDefaultNothing,
  pushDetachedNoRefspec,
  pushMultipleUpstreams,
  pushNoRefsInCommon,
  pushRefspecUnmatched,
  pushRejected,
  pushRemoteNotUpstream,
  pushSourceUnmatched,
  pushUpstreamNameMismatch,
  rebaseTodoInvalid,
  remoteAdvertisesNoRefs,
  remoteExists,
  remoteNameInvalid,
  remoteNotConfigured,
  repositoryDisposed,
  revertMergeNoMainline,
  revparseAmbiguous,
  revparseUnresolved,
  sanitize,
  signedPushUnsupported,
  signerFailed,
  signingFailed,
  sparseDirectoryInvalid,
  sparsePatternFileTooLarge,
  sparsePatternsUnusable,
  stashApplyWouldOverwrite,
  stashIndexConflict,
  stashNotFound,
  stashUntrackedNotRestored,
  tagExists,
  tagNotFound,
  targetDirectoryNotEmpty,
  timestampOutOfRange,
  tooManyRedirects,
  unknownOption,
  unrelatedHistories,
  unsupportedScheme,
  workingTreeDirty,
  workingTreeFileTooLarge,
} from '../../../../src/domain/commands/error.js';
import { sanitizeForDisplay, TsgitError } from '../../../../src/domain/error.js';
import { type FilePath, ObjectId, type RefName } from '../../../../src/domain/objects/object-id.js';

/** An `[fsck]` key half no check reports — spelled as git's own configured
 *  camelCase and lower-cased the way git echoes it, matching the id the
 *  interop fixture drives real git with. */
const UNKNOWN_FSCK_MSG_ID = 'noSuchThing'.toLowerCase();
const FATAL_FSCK_MSG_ID = 'nulInHeader'.toLowerCase();
const SOFT_SEVERITY_WORD = 'warn';

const OID1 = ObjectId.from('a'.repeat(40));
const OID2 = ObjectId.from('b'.repeat(40));

const dummyReportStatus = {
  unpackOk: true,
  refUpdates: [],
} as const;

describe('domain commands error — factory data', () => {
  describe('Given a revision a corrupt commit-ish names', () => {
    describe('When a refusal factory is called', () => {
      it.each([
        ['BAD_OBJECT', badObject],
        ['DESCRIBE_NEITHER_COMMIT_NOR_BLOB', describeNeitherCommitNorBlob],
        ['BLAME_NON_COMMIT', blameNonCommit],
      ] as const)('Then %s carries the revision as typed', (code, factory) => {
        // Arrange
        const sut = factory;

        // Act
        const result = sut('x');

        // Assert
        expect(result.data).toEqual({ code, revision: 'x' });
      });
    });
  });

  describe('Given a detach argument holding a control byte', () => {
    describe('When the detach path refusal is built', () => {
      it('Then data carries the argument rendered for display', () => {
        // Arrange
        const sut = checkoutDetachPathArgument;

        // Act
        const result = sut('a\u001bb');

        // Assert
        expect(result.data).toEqual({ code: 'CHECKOUT_DETACH_PATH_ARGUMENT', argument: 'a\\x1Bb' });
      });
    });
  });

  describe('Given a guessed name holding a control byte', () => {
    describe('When the ambiguous remote-branch refusal is built', () => {
      it('Then data carries the name rendered for display', () => {
        // Arrange
        const sut = checkoutRemoteBranchAmbiguous;

        // Act
        const result = sut('a\u001bb', ['origin', 'other']);

        // Assert
        expect(result.data).toEqual({
          code: 'CHECKOUT_REMOTE_BRANCH_AMBIGUOUS',
          name: 'a\\x1Bb',
          remotes: ['origin', 'other'],
        });
      });
    });

    describe('When the path-or-tracking-branch refusal is built', () => {
      it('Then data carries the name rendered for display', () => {
        // Arrange
        const sut = checkoutPathOrTrackingBranch;

        // Act
        const result = sut('a\u001bb');

        // Assert
        expect(result.data).toEqual({ code: 'CHECKOUT_PATH_OR_TRACKING_BRANCH', name: 'a\\x1Bb' });
      });
    });
  });

  describe('Given the workingTreeDirty error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(workingTreeDirty({ localChanges: ['a' as FilePath], untracked: [] }).data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a'],
          untracked: [],
        });
      });
    });
  });

  describe('Given the pathspecNoMatch error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(pathspecNoMatch('*.zzz').data).toEqual({
          code: 'PATHSPEC_NO_MATCH',
          pattern: '*.zzz',
          patterns: ['*.zzz'],
        });
      });
    });

    describe('When called with several patterns', () => {
      it('Then the first is the pattern and all are listed in order', () => {
        // Arrange + Act
        const result = pathspecNoMatch('n1*', 'n2*');

        // Assert
        expect(result.data).toEqual({
          code: 'PATHSPEC_NO_MATCH',
          pattern: 'n1*',
          patterns: ['n1*', 'n2*'],
        });
        expect(result.message).toBe('PATHSPEC_NO_MATCH: pathspec did not match any files: n1*');
      });
    });
  });

  describe('Given the noInitialCommit error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(noInitialCommit().data).toEqual({ code: 'NO_INITIAL_COMMIT' });
      });
    });
  });

  describe('Given the stashNotFound error helper', () => {
    describe('When called', () => {
      it('Then data carries the requested index and stack size', () => {
        // Arrange + Assert
        expect(stashNotFound(2, 1).data).toEqual({
          code: 'STASH_NOT_FOUND',
          index: 2,
          stackSize: 1,
        });
      });
    });
  });

  describe('Given the stashApplyWouldOverwrite error helper', () => {
    describe('When called with both refusal classes', () => {
      it('Then data carries the classes and their concatenation as paths', () => {
        // Arrange
        const sut = stashApplyWouldOverwrite;

        // Act
        const result = sut({ localChanges: ['a' as FilePath], untracked: ['b' as FilePath] });

        // Assert
        expect(result.data).toEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a', 'b'],
          localChanges: ['a'],
          untracked: ['b'],
        });
        expect('untrackedNotRestored' in result.data).toBe(false);
      });
    });

    describe('When called with a restore report', () => {
      it('Then data carries the report', () => {
        // Arrange
        const sut = stashApplyWouldOverwrite;
        const report = { existing: ['u' as FilePath], blockedAt: 'd' as FilePath };

        // Act
        const result = sut({ localChanges: ['a' as FilePath], untracked: [] }, report);

        // Assert
        expect(result.data).toEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a'],
          localChanges: ['a'],
          untracked: [],
          untrackedNotRestored: report,
        });
      });
    });
  });

  describe('Given the stashUntrackedNotRestored error helper', () => {
    describe('When called with existing paths and a blocking component', () => {
      it('Then data carries both', () => {
        // Arrange
        const report = {
          existing: ['u' as FilePath, 'v/w' as FilePath],
          blockedAt: 'v' as FilePath,
        };

        const sut = stashUntrackedNotRestored;

        // Act
        const result = sut(report);

        // Assert
        expect(result.data).toEqual({
          code: 'STASH_UNTRACKED_NOT_RESTORED',
          existing: ['u', 'v/w'],
          blockedAt: 'v',
        });
      });
    });

    describe('When called with a report without a blocking component', () => {
      it('Then data carries no blockedAt key', () => {
        // Arrange
        const report = { existing: ['u' as FilePath] };

        const sut = stashUntrackedNotRestored;

        // Act
        const result = sut(report);

        // Assert
        expect(result.data).toStrictEqual({
          code: 'STASH_UNTRACKED_NOT_RESTORED',
          existing: ['u'],
        });
        expect('blockedAt' in result.data).toBe(false);
      });
    });
  });

  describe('Given the stashIndexConflict error helper', () => {
    describe('When called with two paths', () => {
      it('Then data carries the code and the paths in the given order', () => {
        // Arrange
        const paths = ['a' as FilePath, 'b' as FilePath];

        // Act
        const sut = stashIndexConflict;
        const result = sut(paths);

        // Assert
        expect(result.data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['a', 'b'] });
      });
    });
  });

  describe('Given the cherryPickMergeNoMainline error helper', () => {
    describe('When called with a merge commit oid', () => {
      it('Then data carries the code and the offending commit', () => {
        // Arrange + Act
        const result = cherryPickMergeNoMainline(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'CHERRY_PICK_MERGE_NO_MAINLINE', commit: OID1 });
        expect(result.message).toBe(
          `CHERRY_PICK_MERGE_NO_MAINLINE: commit ${OID1} is a merge but no -m option was given`,
        );
      });
    });
  });

  describe('Given the revertMergeNoMainline error helper', () => {
    describe('When called with a merge commit oid', () => {
      it('Then data carries the code and the offending commit', () => {
        // Arrange + Act
        const result = revertMergeNoMainline(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'REVERT_MERGE_NO_MAINLINE', commit: OID1 });
        expect(result.message).toBe(
          `REVERT_MERGE_NO_MAINLINE: commit ${OID1} is a merge but no -m option was given`,
        );
      });
    });
  });

  describe('Given the noNames error helper', () => {
    describe('When called with the target oid', () => {
      it('Then data and message carry the code and oid', () => {
        // Arrange + Act
        const result = noNames(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'NO_NAMES', oid: OID1 });
        expect(result.message).toBe(`NO_NAMES: no names found, cannot describe ${OID1}`);
      });
    });
  });

  describe('Given the noAnnotatedNames error helper', () => {
    describe('When called with the target oid', () => {
      it('Then data and message carry the code and oid', () => {
        // Arrange + Act
        const result = noAnnotatedNames(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'NO_ANNOTATED_NAMES', oid: OID1 });
        expect(result.message).toBe(
          `NO_ANNOTATED_NAMES: no annotated tags can describe ${OID1}; try tags: true`,
        );
      });
    });
  });

  describe('Given the noReachableNames error helper', () => {
    describe('When called with the target oid', () => {
      it('Then data and message carry the code and oid', () => {
        // Arrange + Act
        const result = noReachableNames(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'NO_REACHABLE_NAMES', oid: OID1 });
        expect(result.message).toBe(`NO_REACHABLE_NAMES: no tags can describe ${OID1}`);
      });
    });
  });

  describe('Given the noExactMatch error helper', () => {
    describe('When called with the target oid', () => {
      it('Then data and message carry the code and oid', () => {
        // Arrange + Act
        const result = noExactMatch(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'NO_EXACT_MATCH', oid: OID1 });
        expect(result.message).toBe(`NO_EXACT_MATCH: no tag exactly matches ${OID1}`);
      });
    });
  });

  describe('Given the cannotDescribe error helper', () => {
    describe('When called with the target oid', () => {
      it('Then data and message carry the code and oid', () => {
        // Arrange + Act
        const result = cannotDescribe(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'CANNOT_DESCRIBE', oid: OID1 });
        expect(result.message).toBe(`CANNOT_DESCRIBE: cannot describe ${OID1}`);
      });
    });
  });

  describe('Given the pathspecOutsideRepo error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(pathspecOutsideRepo('/etc/passwd' as FilePath).data).toEqual({
          code: 'PATHSPEC_OUTSIDE_REPO',
          path: '/etc/passwd',
        });
      });
    });
  });

  describe('Given the invalidPath error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(invalidPath('/repo-missing').data).toEqual({
          code: 'INVALID_PATH',
          path: '/repo-missing',
        });
      });
    });
  });

  describe('Given the pathspecBeyondSymlink error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(pathspecBeyondSymlink('dir/file' as FilePath).data).toEqual({
          code: 'PATHSPEC_BEYOND_SYMLINK',
          path: 'dir/file',
        });
      });
    });
  });

  describe('Given the nothingToCommit error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = nothingToCommit().data;

        // Assert
        expect(result).toEqual({ code: 'NOTHING_TO_COMMIT' });
      });
    });
  });

  describe('Given the emptyCommitMessage error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = emptyCommitMessage().data;

        // Assert
        expect(result).toEqual({ code: 'EMPTY_COMMIT_MESSAGE' });
      });
    });
  });

  describe('Given the authorUnconfigured error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = authorUnconfigured().data;

        // Assert
        expect(result).toEqual({ code: 'AUTHOR_UNCONFIGURED' });
      });
    });
  });

  describe('Given the branchExists error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(branchExists('refs/heads/x' as RefName).data).toEqual({
          code: 'BRANCH_EXISTS',
          name: 'refs/heads/x',
        });
      });
    });
  });

  describe('Given the branchNotFound error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(branchNotFound('refs/heads/x' as RefName).data).toEqual({
          code: 'BRANCH_NOT_FOUND',
          name: 'refs/heads/x',
        });
      });
    });
  });

  describe('Given the noUpstreamConfigured error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(noUpstreamConfigured('refs/heads/main' as RefName).data).toEqual({
          code: 'NO_UPSTREAM_CONFIGURED',
          branch: 'refs/heads/main',
        });
      });
    });
  });

  describe('Given the tagExists error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(tagExists('refs/tags/v1' as RefName).data).toEqual({
          code: 'TAG_EXISTS',
          name: 'refs/tags/v1',
        });
      });
    });
  });

  describe('Given the tagNotFound error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(tagNotFound('refs/tags/v1' as RefName).data).toEqual({
          code: 'TAG_NOT_FOUND',
          name: 'refs/tags/v1',
        });
      });
    });
  });

  describe('Given the invalidUrl error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = invalidUrl('bad').data;

        // Assert
        expect(result).toEqual({ code: 'INVALID_URL', reason: 'bad' });
      });
    });
  });

  describe('Given the blockedHost error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(blockedHost('1.2.3.4', 'private').data).toEqual({
          code: 'BLOCKED_HOST',
          host: '1.2.3.4',
          reason: 'private',
        });
      });
    });
  });

  describe('Given the tooManyRedirects error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = tooManyRedirects(6).data;

        // Assert
        expect(result).toEqual({ code: 'TOO_MANY_REDIRECTS', count: 6 });
      });
    });
  });

  describe('Given the unsupportedScheme error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(unsupportedScheme('ftp').data).toEqual({
          code: 'UNSUPPORTED_SCHEME',
          scheme: 'ftp',
        });
      });
    });
  });

  describe('Given the targetDirectoryNotEmpty error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(targetDirectoryNotEmpty('/repo' as FilePath).data).toEqual({
          code: 'TARGET_DIRECTORY_NOT_EMPTY',
          path: '/repo',
        });
      });
    });
  });

  describe('Given the remoteAdvertisesNoRefs error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = remoteAdvertisesNoRefs().data;

        // Assert
        expect(result).toEqual({ code: 'REMOTE_ADVERTISES_NO_REFS' });
      });
    });
  });

  describe('Given the nonFastForward error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(nonFastForward('refs/heads/main' as RefName, OID1, OID2).data).toEqual({
          code: 'NON_FAST_FORWARD',
          ref: 'refs/heads/main',
          local: OID1,
          remote: OID2,
        });
      });
    });
  });

  describe('Given the octopusMergeFailed error helper', () => {
    describe('When called', () => {
      it('Then data carries the head and the reason', () => {
        // Arrange
        const sut = octopusMergeFailed;

        // Act
        const result = sut('b2', 'conflict-before-last-head');

        // Assert
        expect(result.data).toEqual({
          code: 'OCTOPUS_MERGE_FAILED',
          head: 'b2',
          reason: 'conflict-before-last-head',
        });
      });
    });
  });

  describe('Given the sparseDirectoryInvalid error helper', () => {
    describe('When called with each fault', () => {
      it.each([
        ['leading-slash'],
        ['leading-exclamation-mark'],
        ['glob-character'],
        ['tracked-path'],
        ['outside-repository'],
        ['nul-byte'],
      ] as const)('Then data carries the directory and reason=%s', (reason) => {
        // Arrange
        const sut = sparseDirectoryInvalid;

        // Act
        const result = sut('src/lib', reason);

        // Assert
        expect(result.data).toEqual({
          code: 'SPARSE_DIRECTORY_INVALID',
          directory: 'src/lib',
          reason,
        });
      });
    });

    describe('When the directory holds a control character and a non-ASCII letter', () => {
      it('Then the message escapes them and data keeps them raw', () => {
        // Arrange
        const sut = sparseDirectoryInvalid;

        // Act
        const result = sut('caf\u00e9\u0001*', 'glob-character');

        // Assert
        expect(result.message).toBe(
          'SPARSE_DIRECTORY_INVALID: invalid sparse directory "caf\\xE9\\x01*": glob-character',
        );
        expect(result.data).toEqual({
          code: 'SPARSE_DIRECTORY_INVALID',
          directory: 'caf\u00e9\u0001*',
          reason: 'glob-character',
        });
      });
    });
  });

  describe('Given the sparsePatternsUnusable error helper', () => {
    describe('When called with each reason', () => {
      it.each([['absent'], ['not-cone']] as const)('Then data carries reason=%s', (reason) => {
        // Arrange
        const sut = sparsePatternsUnusable;

        // Act
        const result = sut(reason);

        // Assert
        expect(result.data).toEqual({ code: 'SPARSE_PATTERNS_UNUSABLE', reason });
      });
    });
  });

  describe('Given the pushMultipleUpstreams error helper', () => {
    describe('When called', () => {
      it('Then data carries the branch', () => {
        // Arrange
        const sut = pushMultipleUpstreams;

        // Act
        const result = sut('refs/heads/main' as RefName);

        // Assert
        expect(result.data).toEqual({ code: 'PUSH_MULTIPLE_UPSTREAMS', branch: 'refs/heads/main' });
      });
    });
  });

  describe('Given the fastForwardMultipleBranches error helper', () => {
    describe('When called', () => {
      it('Then data carries the code alone', () => {
        // Arrange
        const sut = fastForwardMultipleBranches;

        // Act
        const result = sut();

        // Assert
        expect(result.data).toEqual({ code: 'FAST_FORWARD_MULTIPLE_BRANCHES' });
      });
    });
  });

  describe('Given the pullEmptyHeadMultipleBranches error helper', () => {
    describe('When called', () => {
      it('Then data carries the code alone', () => {
        // Arrange
        const sut = pullEmptyHeadMultipleBranches;

        // Act
        const result = sut();

        // Assert
        expect(result.data).toEqual({ code: 'PULL_EMPTY_HEAD_MULTIPLE_BRANCHES' });
      });
    });
  });

  describe('Given the pullRebaseUnbornIndex error helper', () => {
    describe('When called', () => {
      it('Then data carries the code alone', () => {
        // Arrange
        const sut = pullRebaseUnbornIndex;

        // Act
        const result = sut();

        // Assert
        expect(result.data).toEqual({ code: 'PULL_REBASE_UNBORN_INDEX' });
      });
    });
  });

  describe('Given the pullRebaseMultipleBranches error helper', () => {
    describe('When called', () => {
      it('Then data carries the code alone', () => {
        // Arrange
        const sut = pullRebaseMultipleBranches;

        // Act
        const result = sut();

        // Assert
        expect(result.data).toEqual({ code: 'PULL_REBASE_MULTIPLE_BRANCHES' });
      });
    });
  });

  describe('Given the pullDivergentBranches error helper', () => {
    describe('When called', () => {
      it('Then data carries the code alone', () => {
        // Arrange
        const sut = pullDivergentBranches;

        // Act
        const result = sut();

        // Assert
        expect(result.data).toEqual({ code: 'PULL_DIVERGENT_BRANCHES' });
      });
    });
  });

  describe('Given the unrelatedHistories error helper', () => {
    describe('When called', () => {
      it('Then data carries the code alone', () => {
        // Arrange
        const sut = unrelatedHistories;

        // Act
        const result = sut();

        // Assert
        expect(result.data).toEqual({ code: 'UNRELATED_HISTORIES' });
      });
    });
  });

  describe('Given the pushRejected error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(
          pushRejected('refs/heads/main' as RefName, 'declined', dummyReportStatus).data,
        ).toEqual({
          code: 'PUSH_REJECTED',
          ref: 'refs/heads/main',
          reason: 'declined',
          reportStatus: dummyReportStatus,
        });
      });
    });
  });

  describe('Given the mergeHasConflicts helper variant (default paths)', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(mergeHasConflicts(3).data).toEqual({
          code: 'MERGE_HAS_CONFLICTS',
          count: 3,
          paths: [],
        });
      });
    });
  });

  describe('Given the mergeHasConflicts helper variant (explicit paths)', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(mergeHasConflicts(2, ['a.txt' as FilePath, 'b.txt' as FilePath]).data).toEqual({
          code: 'MERGE_HAS_CONFLICTS',
          count: 2,
          paths: ['a.txt', 'b.txt'],
        });
      });
    });
  });

  describe('Given more conflict paths than the cap', () => {
    describe('When mergeHasConflicts is called', () => {
      it('Then the paths array is truncated', () => {
        // Arrange — 150 fake paths exceeds MAX_CONFLICT_PATHS_IN_ERROR (100).
        const paths = Array.from({ length: 150 }, (_, i) => `f${i}.txt` as FilePath);

        // Act
        const err = mergeHasConflicts(150, paths);
        const data = err.data as {
          readonly code: string;
          readonly count: number;
          readonly paths: ReadonlyArray<string>;
          readonly truncated?: boolean;
        };

        // Assert — count reflects the full conflict total; paths is capped; the
        // truncated flag fires so observers know the elision happened.
        expect(data.count).toBe(150);
        expect(data.paths).toHaveLength(100);
        expect(data.paths[0]).toBe('f0.txt');
        expect(data.paths[99]).toBe('f99.txt');
        expect(data.truncated).toBe(true);
      });
    });
  });

  describe('Given paths fitting under the cap', () => {
    describe('When mergeHasConflicts is called', () => {
      it('Then truncated is not set', () => {
        // Arrange
        const paths = Array.from({ length: 5 }, (_, i) => `f${i}.txt` as FilePath);

        // Act
        const err = mergeHasConflicts(5, paths);
        const data = err.data as { readonly truncated?: boolean };

        // Assert — truncated field absent (not just false) when no elision happened.
        expect(data.truncated).toBeUndefined();
      });
    });
  });

  describe('Given paths exactly at the cap', () => {
    describe('When mergeHasConflicts is called', () => {
      it('Then all paths are kept and truncated is omitted', () => {
        // Arrange — exactly MAX_CONFLICT_PATHS_IN_ERROR (100) paths: the boundary
        // where `paths.length > cap` is false and `>= cap` would be true.
        const paths = Array.from({ length: 100 }, (_, i) => `f${i}.txt` as FilePath);

        // Act
        const err = mergeHasConflicts(100, paths);
        const data = err.data as {
          readonly paths: ReadonlyArray<string>;
          readonly truncated?: boolean;
        };

        // Assert — no elision: every path retained, truncated field absent.
        expect(data.paths).toHaveLength(100);
        expect(data.truncated).toBeUndefined();
      });
    });
  });

  describe('Given the checkoutOverwriteDirty error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(
          checkoutOverwriteDirty({ localChanges: ['a' as FilePath], untracked: [] }).data,
        ).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['a'],
          untracked: [],
        });
      });
    });
  });

  describe('Given the revparseAmbiguous error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(revparseAmbiguous('abc1', [OID1, OID2]).data).toEqual({
          code: 'REVPARSE_AMBIGUOUS',
          expression: 'abc1',
          candidates: [OID1, OID2],
        });
      });
    });
  });

  describe('Given the revparseUnresolved error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(revparseUnresolved('foo').data).toEqual({
          code: 'REVPARSE_UNRESOLVED',
          expression: 'foo',
        });
      });
    });
  });

  describe('Given the emptyPathspec error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange
        const result = emptyPathspec().data;

        // Assert
        expect(result).toEqual({ code: 'EMPTY_PATHSPEC' });
      });
    });
  });

  describe('Given the operationInProgress error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(operationInProgress('merge').data).toEqual({
          code: 'OPERATION_IN_PROGRESS',
          operation: 'merge',
        });
      });
    });
  });

  describe('Given the noOperationInProgress error helper', () => {
    describe('When called', () => {
      it.each([['merge'], ['rebase']] as const)('Then data carries operation=%s', (operation) => {
        // Arrange + Act
        const result = noOperationInProgress(operation);

        // Assert
        expect(result.data).toEqual({
          code: 'NO_OPERATION_IN_PROGRESS',
          operation,
        });
      });
    });
  });

  describe('Given the maxRefspecsExceeded error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(maxRefspecsExceeded(2000, 1024).data).toEqual({
          code: 'MAX_REFSPECS_EXCEEDED',
          count: 2000,
          limit: 1024,
        });
      });
    });
  });

  describe('Given the remoteNotConfigured error helper', () => {
    describe('When called', () => {
      it('Then data matches expected shape', () => {
        // Arrange + Assert
        expect(remoteNotConfigured('upstream').data).toEqual({
          code: 'REMOTE_NOT_CONFIGURED',
          remote: 'upstream',
        });
      });
    });
  });

  describe('Given the remoteExists error helper', () => {
    describe('When called', () => {
      it('Then data carries the remote name and the REMOTE_EXISTS code', () => {
        // Arrange + Assert
        expect(remoteExists('origin').data).toEqual({
          code: 'REMOTE_EXISTS',
          remote: 'origin',
        });
      });
    });
  });

  describe('Given the remoteNameInvalid error helper', () => {
    describe('When called with a printable reason', () => {
      it('Then data carries the verbatim name and reason', () => {
        // Arrange + Assert
        expect(remoteNameInvalid('a\rb', 'control char').data).toEqual({
          code: 'REMOTE_NAME_INVALID',
          name: 'a\\x0Db',
          reason: 'control char',
        });
      });
    });
  });

  describe('Given a reason for invalidOption', () => {
    describe('When invalidOption is called with option="cwd"', () => {
      it.each([
        {
          reason: 'must be absolute',
          expected: 'must be absolute',
          label: 'a printable reason carries verbatim, alongside the verbatim option name',
        },
        {
          reason: 'bad\rvalue',
          expected: 'bad\\x0Dvalue',
          label: 'a reason with a CR byte is sanitized via \\xNN',
        },
      ])('Then $label', ({ reason, expected }) => {
        // Arrange + Act
        const result = invalidOption('cwd', reason);

        // Assert
        expect(result.data).toEqual({
          code: 'INVALID_OPTION',
          option: 'cwd',
          reason: expected,
        });
      });
    });
  });

  describe('Given no arguments', () => {
    describe('When repositoryDisposed', () => {
      it('Then data has only the code', () => {
        // Arrange
        const result = repositoryDisposed().data;

        // Assert
        expect(result).toEqual({ code: 'REPOSITORY_DISPOSED' });
      });
    });
  });

  describe('Given a path, size, and limit', () => {
    describe('When workingTreeFileTooLarge', () => {
      it('Then data carries every field verbatim', () => {
        // Arrange + Assert
        expect(workingTreeFileTooLarge('big.bin' as FilePath, 300, 256).data).toEqual({
          code: 'WORKING_TREE_FILE_TOO_LARGE',
          path: 'big.bin',
          size: 300,
          limit: 256,
        });
      });
    });
    describe('When gitignoreFileTooLarge', () => {
      it('Then data carries every field verbatim', () => {
        // Arrange + Assert
        expect(gitignoreFileTooLarge('.gitignore' as FilePath, 2_000_000, 1_048_576).data).toEqual({
          code: 'GITIGNORE_FILE_TOO_LARGE',
          path: '.gitignore',
          size: 2_000_000,
          limit: 1_048_576,
        });
      });
    });
    describe('When sparsePatternFileTooLarge', () => {
      it('Then data carries every field verbatim', () => {
        // Arrange + Assert
        expect(
          sparsePatternFileTooLarge('info/sparse-checkout' as FilePath, 2_000_000, 1_048_576).data,
        ).toEqual({
          code: 'SPARSE_PATTERN_FILE_TOO_LARGE',
          path: 'info/sparse-checkout',
          size: 2_000_000,
          limit: 1_048_576,
        });
      });
    });
  });

  describe('Given runtime and reason', () => {
    describe('When adapterUnavailable', () => {
      it('Then data carries verbatim runtime and sanitized reason', () => {
        // Arrange + Assert
        expect(adapterUnavailable('node', 'process.versions missing').data).toEqual({
          code: 'ADAPTER_UNAVAILABLE',
          runtime: 'node',
          reason: 'process.versions missing',
        });
      });
    });
  });

  describe('Given a reason with a control byte', () => {
    describe('When adapterUnavailable', () => {
      it('Then reason is sanitized', () => {
        // Arrange + Assert
        expect(adapterUnavailable('browser', 'no\x07OPFS').data).toEqual({
          code: 'ADAPTER_UNAVAILABLE',
          runtime: 'browser',
          reason: 'no\\x07OPFS',
        });
      });
    });
  });

  describe('Given a requested, declared, and source', () => {
    describe('When objectFormatConflict', () => {
      it('Then data carries all three verbatim', () => {
        // Arrange + Assert
        expect(objectFormatConflict('sha256', 'sha1', 'option').data).toEqual({
          code: 'OBJECT_FORMAT_CONFLICT',
          requested: 'sha256',
          declared: 'sha1',
          source: 'option',
        });
      });
    });
  });

  describe('Given a hook, exit code, and stderr', () => {
    describe('When hookFailed', () => {
      it('Then data carries every field verbatim', () => {
        // Arrange + Assert
        expect(hookFailed('pre-commit', 1, 'lint failed').data).toEqual({
          code: 'HOOK_FAILED',
          hook: 'pre-commit',
          exitCode: 1,
          stderr: 'lint failed',
        });
      });
    });
  });

  describe('Given stderr with a CR byte', () => {
    describe('When hookFailed', () => {
      it('Then stderr is sanitized via \\xNN', () => {
        // Arrange + Assert
        expect(hookFailed('commit-msg', 2, 'bad\rmsg').data).toEqual({
          code: 'HOOK_FAILED',
          hook: 'commit-msg',
          exitCode: 2,
          stderr: 'bad\\x0Dmsg',
        });
      });
    });
  });

  describe('Given stderr one byte over the cap', () => {
    describe('When hookFailed', () => {
      it('Then stderr is truncated to the cap', () => {
        // Arrange — printable bytes so sanitization is length-stable; one past the cap.
        const oversized = 'x'.repeat(MAX_HOOK_STDERR_IN_ERROR + 1);

        // Act
        const data = hookFailed('pre-push', 1, oversized).data as { readonly stderr: string };

        // Assert
        expect(data.stderr).toHaveLength(MAX_HOOK_STDERR_IN_ERROR);
      });
    });
  });
});

describe('sanitize helper', () => {
  describe('Given a value sanitize keeps verbatim', () => {
    describe('When sanitize', () => {
      it.each([
        {
          input: 'hello world 123',
          expected: 'hello world 123',
          label: 'printable ASCII is returned unchanged',
        },
        {
          input: 'a\tb\nc',
          expected: 'a\tb\nc',
          label: 'a tab and newline are preserved verbatim',
        },
        {
          input: 'a~b',
          expected: 'a~b',
          label: 'a tilde (0x7e, the printable-range upper bound) is kept verbatim',
        },
      ])('Then $label', ({ input, expected }) => {
        // Arrange
        const result = sanitize(input);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a value sanitize escapes as \\xNN', () => {
    describe('When sanitize', () => {
      it.each([
        { input: 'a\rb', expected: 'a\\x0Db', label: 'CR and other control bytes are escaped' },
        { input: 'a\0b', expected: 'a\\x00b', label: 'a NUL byte is escaped as \\x00' },
        {
          input: 'a\x80b',
          expected: 'a\\x80b',
          label: 'a high-byte non-ASCII character is escaped',
        },
        {
          input: 'a\x7Fb',
          expected: 'a\\x7Fb',
          label: 'DEL (0x7f, just past the printable upper bound) is escaped',
        },
      ])('Then $label', ({ input, expected }) => {
        // Arrange
        const result = sanitize(input);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('domain commands error — config factory data', () => {
  describe('Given the configKeyInvalid helper', () => {
    describe('When called with reason="empty-section" and no position', () => {
      it('Then data omits the position field', () => {
        // Arrange + Act
        const result = configKeyInvalid('.name', 'empty-section');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_KEY_INVALID',
          key: '.name',
          reason: 'empty-section',
        });
        expect(result.data).not.toHaveProperty('position');
      });
    });

    describe('When called with reason="missing-name" and no position', () => {
      it('Then data omits the position field', () => {
        // Arrange + Act
        const result = configKeyInvalid('user.', 'missing-name');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_KEY_INVALID',
          key: 'user.',
          reason: 'missing-name',
        });
        expect(result.data).not.toHaveProperty('position');
      });
    });

    describe('When called with reason="bad-character" and a position', () => {
      it('Then data carries the exact position number', () => {
        // Arrange + Act
        const result = configKeyInvalid('1user.name', 'bad-character', 0);

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_KEY_INVALID',
          key: '1user.name',
          reason: 'bad-character',
          position: 0,
        });
      });
    });

    describe('When called with a key containing a control character', () => {
      it('Then the key is sanitized for display', () => {
        // Arrange + Act
        const result = configKeyInvalid('user.\x07name', 'bad-character', 5);

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_KEY_INVALID',
          key: 'user.\\x07name',
          reason: 'bad-character',
          position: 5,
        });
      });
    });
  });

  describe('Given the configValueInvalid helper', () => {
    describe('When called', () => {
      it('Then data carries the sanitized key, reason, and exact position', () => {
        // Arrange + Act
        const result = configValueInvalid('user.name', 3);

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_VALUE_INVALID',
          key: 'user.name',
          reason: 'control-character',
          position: 3,
        });
      });
    });
  });

  describe('Given the configMultipleValues helper', () => {
    describe('When called without a scope and requested="read"', () => {
      it('Then data omits the scope field', () => {
        // Arrange + Act
        const result = configMultipleValues('remote.origin.fetch', 2, 'read');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_MULTIPLE_VALUES',
          key: 'remote.origin.fetch',
          count: 2,
          requested: 'read',
        });
        expect(result.data).not.toHaveProperty('scope');
      });
    });

    describe('When called with a scope and requested="overwrite"', () => {
      it('Then data carries every field', () => {
        // Arrange + Act
        const result = configMultipleValues('remote.origin.fetch', 3, 'overwrite', 'local');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_MULTIPLE_VALUES',
          key: 'remote.origin.fetch',
          count: 3,
          requested: 'overwrite',
          scope: 'local',
        });
      });
    });

    describe('When called with requested="remove"', () => {
      it('Then the requested literal round-trips', () => {
        // Arrange + Act
        const result = configMultipleValues('user.email', 4, 'remove');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_MULTIPLE_VALUES',
          key: 'user.email',
          count: 4,
          requested: 'remove',
        });
      });
    });
  });

  describe('Given the configSectionNotFound helper', () => {
    describe('When called', () => {
      it('Then data carries the sanitized name and scope', () => {
        // Arrange + Act
        const result = configSectionNotFound('remote.\x07origin', 'global');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_SECTION_NOT_FOUND',
          name: 'remote.\\x07origin',
          scope: 'global',
        });
      });
    });
  });

  describe('Given the configScopeNotAvailable helper', () => {
    describe('When called with reason="browser-adapter"', () => {
      it('Then data round-trips with the browser-adapter reason', () => {
        // Arrange + Act
        const result = configScopeNotAvailable('global', 'browser-adapter');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_SCOPE_NOT_AVAILABLE',
          scope: 'global',
          reason: 'browser-adapter',
        });
      });
    });

    describe('When called with reason="worktree-extension-unset"', () => {
      it('Then data round-trips with the worktree-extension-unset reason', () => {
        // Arrange + Act
        const result = configScopeNotAvailable('worktree', 'worktree-extension-unset');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_SCOPE_NOT_AVAILABLE',
          scope: 'worktree',
          reason: 'worktree-extension-unset',
        });
      });
    });

    describe('When called with reason="repository-not-accepted"', () => {
      it('Then data round-trips with the repository-not-accepted reason', () => {
        // Arrange + Act
        const result = configScopeNotAvailable('local', 'repository-not-accepted');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_SCOPE_NOT_AVAILABLE',
          scope: 'local',
          reason: 'repository-not-accepted',
        });
      });
    });
  });

  describe('Given the configSystemPathUnresolved helper', () => {
    describe('When called', () => {
      it('Then data carries only the code', () => {
        // Arrange + Act
        const result = configSystemPathUnresolved();

        // Assert
        expect(result.data).toEqual({ code: 'CONFIG_SYSTEM_PATH_UNRESOLVED' });
      });
    });
  });

  describe('Given the configMissingValue helper', () => {
    describe("When called with key='user.name', source='/abs/.git/config', line=2", () => {
      it('Then data carries code, key, source, and line individually', () => {
        // Arrange + Act
        const result = configMissingValue('user.name', '/abs/.git/config', 2);

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_MISSING_VALUE');
        if (data.code !== 'CONFIG_MISSING_VALUE') return;
        expect(data.key).toBe('user.name');
        expect(data.source).toBe('/abs/.git/config');
        expect(data.line).toBe(2);
      });
    });
  });

  describe('Given the ambiguousOption helper', () => {
    describe('When called with an abbreviation two options start', () => {
      it('Then data carries code, option and both candidates', () => {
        // Arrange
        const sut = ambiguousOption;

        // Act
        const result = sut('--co', ['--commit', '--continue']);

        // Assert
        expect(result.data).toEqual({
          code: 'AMBIGUOUS_OPTION',
          option: '--co',
          candidates: ['--commit', '--continue'],
        });
      });
    });
  });

  describe('Given the unknownOption helper', () => {
    describe('When called with an option git does not know', () => {
      it('Then data carries code and option', () => {
        // Arrange
        const sut = unknownOption;

        // Act
        const result = sut('--bogus');

        // Assert
        expect(result.data).toEqual({ code: 'UNKNOWN_OPTION', option: '--bogus' });
      });
    });
  });

  describe('Given the badBranchMergeOptions helper', () => {
    describe('When called with a branch and split_cmdline reason', () => {
      it('Then data carries code, branch and reason', () => {
        // Arrange
        const sut = badBranchMergeOptions;

        // Act
        const result = sut('main', 'unclosed quote');

        // Assert
        expect(result.data).toEqual({
          code: 'BAD_BRANCH_MERGE_OPTIONS',
          branch: 'main',
          reason: 'unclosed quote',
        });
      });
    });
  });

  describe('Given the configUnknownValue helper', () => {
    describe('When called with an unknown diff.algorithm entry', () => {
      it('Then data carries code, key, value, source and line', () => {
        // Arrange
        const sut = configUnknownValue;

        // Act
        const result = sut('diff.algorithm', 'bogus', '/abs/.git/config', 4);

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_UNKNOWN_VALUE',
          key: 'diff.algorithm',
          value: 'bogus',
          source: '/abs/.git/config',
          line: 4,
        });
      });
    });
  });

  describe('Given the configNegativeLength helper', () => {
    describe('When called with a negative merge.log entry', () => {
      it('Then data carries code, key, value, source and line', () => {
        // Arrange
        const sut = configNegativeLength;

        // Act
        const result = sut('merge.log', '-1', '/abs/.git/config', 11);

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_NEGATIVE_LENGTH',
          key: 'merge.log',
          value: '-1',
          source: '/abs/.git/config',
          line: 11,
        });
      });
    });
  });

  describe('Given the configBadNumericValue helper', () => {
    describe("When called with key='core.loosecompression', source='/abs/.git/config', value='', reason='invalid unit'", () => {
      it('Then data carries code, key, source, value, and reason individually', () => {
        // Arrange + Act
        const result = configBadNumericValue(
          'core.loosecompression',
          '/abs/.git/config',
          '',
          'invalid unit',
        );

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code !== 'CONFIG_BAD_NUMERIC_VALUE') return;
        expect(data.key).toBe('core.loosecompression');
        expect(data.source).toBe('/abs/.git/config');
        expect(data.value).toBe('');
        expect(data.reason).toBe('invalid unit');
      });
    });

    describe("When called with key='core.loosecompression', source='/abs/.git/config', value='2147483648', reason='out of range'", () => {
      it('Then data carries code, key, source, value, and reason individually', () => {
        // Arrange + Act
        const result = configBadNumericValue(
          'core.loosecompression',
          '/abs/.git/config',
          '2147483648',
          'out of range',
        );

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code !== 'CONFIG_BAD_NUMERIC_VALUE') return;
        expect(data.key).toBe('core.loosecompression');
        expect(data.source).toBe('/abs/.git/config');
        expect(data.value).toBe('2147483648');
        expect(data.reason).toBe('out of range');
      });
    });

    describe('When called with a value containing a control byte', () => {
      it('Then data.value is sanitized for display', () => {
        // Arrange + Act
        const result = configBadNumericValue(
          'core.loosecompression',
          '/abs/.git/config',
          '\x01bad',
          'invalid unit',
        );

        // Assert — control bytes are escaped so the rendered error cannot be injected
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        if (data.code !== 'CONFIG_BAD_NUMERIC_VALUE') return;
        expect(data.value).toBe('\\x01bad');
      });
    });
  });

  describe('Given the eolRoundTripUnsafe helper', () => {
    describe.each([
      ['lf-to-crlf', { path: 'b2' as FilePath, loss: 'lf-to-crlf' as const, crlf: 0, loneLf: 2 }],
      [
        'crlf-to-lf',
        { path: 'a/c.txt' as FilePath, loss: 'crlf-to-lf' as const, crlf: 3, loneLf: 1 },
      ],
    ])('When built from a %s round trip', (_loss, roundTrip) => {
      it('Then data carries each field', () => {
        // Arrange + Act
        const result = eolRoundTripUnsafe(roundTrip);

        // Assert
        const data = result.data;
        expect(data.code).toBe('EOL_ROUND_TRIP_UNSAFE');
        if (data.code !== 'EOL_ROUND_TRIP_UNSAFE') return;
        expect(data.path).toBe(roundTrip.path);
        expect(data.loss).toBe(roundTrip.loss);
        expect(data.crlf).toBe(roundTrip.crlf);
        expect(data.loneLf).toBe(roundTrip.loneLf);
      });
    });
  });

  describe('Given the configBadBooleanValue helper', () => {
    describe("When called with key='core.bare', source='/abs/.git/config', value='maybe'", () => {
      it('Then data carries code, key, source, and value individually', () => {
        // Arrange + Act
        const result = configBadBooleanValue('core.bare', '/abs/.git/config', 'maybe');

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        if (data.code !== 'CONFIG_BAD_BOOLEAN_VALUE') return;
        expect(data.key).toBe('core.bare');
        expect(data.source).toBe('/abs/.git/config');
        expect(data.value).toBe('maybe');
      });
    });

    describe('When called with a value containing a control byte', () => {
      it('Then data.value is sanitized for display', () => {
        // Arrange + Act
        const result = configBadBooleanValue('core.bare', '/abs/.git/config', '\x01bad');

        // Assert — control bytes are escaped so the rendered error cannot be injected
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        if (data.code !== 'CONFIG_BAD_BOOLEAN_VALUE') return;
        expect(data.value).toBe('\\x01bad');
      });
    });

    describe('When called with a key whose subsection carries a control byte', () => {
      it('Then data.key is sanitized for display — subsections are file-verbatim bytes', () => {
        // Arrange + Act — a `[filter "<ESC>[2J"]` style subsection reaches the key
        const result = configBadBooleanValue(
          'filter.\x1b[2J.required',
          '/abs/.git/config',
          'maybe',
        );

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        if (data.code !== 'CONFIG_BAD_BOOLEAN_VALUE') return;
        expect(data.key).toBe('filter.\\x1B[2J.required');
      });
    });
  });

  describe('Given variable GIT_OPTIONAL_LOCKS and value bogus', () => {
    describe('When envBadBooleanValue is called', () => {
      it('Then data is { code, variable, value } and the message is git_env_bool text', () => {
        // Arrange + Act
        const sut = envBadBooleanValue;
        const result = sut('GIT_OPTIONAL_LOCKS', 'bogus');

        // Assert
        const data = result.data;
        expect(data.code).toBe('ENV_BAD_BOOLEAN_VALUE');
        if (data.code !== 'ENV_BAD_BOOLEAN_VALUE') return;
        expect(data.variable).toBe('GIT_OPTIONAL_LOCKS');
        expect(data.value).toBe('bogus');
        expect(result.message).toBe(
          "ENV_BAD_BOOLEAN_VALUE: bad boolean environment value 'bogus' for 'GIT_OPTIONAL_LOCKS'",
        );
      });
    });
  });

  describe('Given a value with a control character', () => {
    describe('When envBadBooleanValue is called', () => {
      it('Then value is sanitised for display', () => {
        // Arrange + Act
        const sut = envBadBooleanValue;
        const result = sut('GIT_OPTIONAL_LOCKS', '\x01bad');

        // Assert
        const data = result.data;
        expect(data.code).toBe('ENV_BAD_BOOLEAN_VALUE');
        if (data.code !== 'ENV_BAD_BOOLEAN_VALUE') return;
        expect(data.value).toBe('\\x01bad');
      });
    });
  });

  describe('Given the configBadBooleanLiteral helper', () => {
    describe("When called with key='push.gpgsign', source='/abs/.git/config', value='maybe'", () => {
      it('Then data carries code, key, source, and value individually', () => {
        // Arrange + Act
        const result = configBadBooleanLiteral('push.gpgsign', '/abs/.git/config', 'maybe');

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_LITERAL');
        if (data.code !== 'CONFIG_BAD_BOOLEAN_LITERAL') return;
        expect(data.key).toBe('push.gpgsign');
        expect(data.source).toBe('/abs/.git/config');
        expect(data.value).toBe('maybe');
      });
    });

    describe('When called with a value containing a control byte', () => {
      it('Then data.value is sanitized for display', () => {
        // Arrange + Act
        const result = configBadBooleanLiteral('push.gpgsign', '/abs/.git/config', '\x01bad');

        // Assert — control bytes are escaped so the rendered error cannot be injected
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_LITERAL');
        if (data.code !== 'CONFIG_BAD_BOOLEAN_LITERAL') return;
        expect(data.value).toBe('\\x01bad');
      });
    });
  });

  describe('Given the configUnknownNegotiationAlgorithm helper', () => {
    describe("When called with value='bogus'", () => {
      it('Then data carries code and value', () => {
        // Arrange + Act
        const result = configUnknownNegotiationAlgorithm('bogus');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM',
          value: 'bogus',
        });
      });
    });

    describe('When called with a value containing a control byte', () => {
      it('Then data.value is sanitized for display', () => {
        // Arrange + Act
        const result = configUnknownNegotiationAlgorithm('\x01bad');

        // Assert
        expect(result.data).toEqual({
          code: 'CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM',
          value: '\\x01bad',
        });
      });
    });
  });

  describe('Given the configBadZlibLevel helper', () => {
    describe('When called', () => {
      it.each([[99], [-2]] as const)('Then data carries code and level=%i', (level) => {
        // Arrange + Act
        const result = configBadZlibLevel(level);

        // Assert
        const data = result.data;
        expect(data.code).toBe('CONFIG_BAD_ZLIB_LEVEL');
        if (data.code !== 'CONFIG_BAD_ZLIB_LEVEL') return;
        expect(data.level).toBe(level);
      });
    });
  });

  describe('Given the fsckUnknownMsgId helper', () => {
    describe("When called with an id no check reports, source='/abs/.git/config', line=4", () => {
      it('Then data carries code, msgId, source, and line individually', () => {
        // Arrange + Act
        const sut = fsckUnknownMsgId;
        const result = sut(UNKNOWN_FSCK_MSG_ID, '/abs/.git/config', 4);

        // Assert
        const data = result.data;
        expect(data.code).toBe('FSCK_UNKNOWN_MSG_ID');
        if (data.code !== 'FSCK_UNKNOWN_MSG_ID') return;
        expect(data.msgId).toBe(UNKNOWN_FSCK_MSG_ID);
        expect(data.source).toBe('/abs/.git/config');
        expect(data.line).toBe(4);
      });
    });

    describe('When called with a msgId containing a control byte', () => {
      it('Then data.msgId is sanitized for display', () => {
        // Arrange + Act
        const sut = fsckUnknownMsgId;
        const result = sut(`\x1B[2J${UNKNOWN_FSCK_MSG_ID}`, '/abs/.git/config', 4);

        // Assert — control bytes are escaped so the rendered error cannot be injected
        const data = result.data;
        expect(data.code).toBe('FSCK_UNKNOWN_MSG_ID');
        if (data.code !== 'FSCK_UNKNOWN_MSG_ID') return;
        expect(data.msgId).toBe(`\\x1B[2J${UNKNOWN_FSCK_MSG_ID}`);
        expect(data.source).toBe('/abs/.git/config');
        expect(data.line).toBe(4);
      });
    });
  });

  describe('Given the fsckCannotDemote helper', () => {
    describe("When called with a fatal id, 'ignore', source='/abs/.git/config', line=7", () => {
      it('Then data carries code, msgId, severity, source, and line individually', () => {
        // Arrange + Act
        const sut = fsckCannotDemote;
        const result = sut(FATAL_FSCK_MSG_ID, 'ignore', '/abs/.git/config', 7);

        // Assert
        const data = result.data;
        expect(data.code).toBe('FSCK_CANNOT_DEMOTE');
        if (data.code !== 'FSCK_CANNOT_DEMOTE') return;
        expect(data.msgId).toBe(FATAL_FSCK_MSG_ID);
        expect(data.severity).toBe('ignore');
        expect(data.source).toBe('/abs/.git/config');
        expect(data.line).toBe(7);
      });
    });

    describe('When called with a severity word containing a control byte', () => {
      it('Then data.severity is sanitized for display', () => {
        // Arrange + Act
        const sut = fsckCannotDemote;
        const result = sut(
          FATAL_FSCK_MSG_ID,
          `\x1B[2J${SOFT_SEVERITY_WORD}`,
          '/abs/.git/config',
          7,
        );

        // Assert
        const data = result.data;
        expect(data.code).toBe('FSCK_CANNOT_DEMOTE');
        if (data.code !== 'FSCK_CANNOT_DEMOTE') return;
        expect(data.severity).toBe(`\\x1B[2J${SOFT_SEVERITY_WORD}`);
      });
    });
  });
});

describe('domain commands error — extractDetail message formatting', () => {
  type Case = readonly [CommandError, string];
  const cases: ReadonlyArray<Case> = [
    [
      {
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['a' as FilePath],
        untracked: ['b' as FilePath],
      },
      'WORKING_TREE_DIRTY: working tree has uncommitted changes: 2 files',
    ],
    [
      { code: 'PATHSPEC_NO_MATCH', pattern: '*.zzz', patterns: ['*.zzz'] },
      'PATHSPEC_NO_MATCH: pathspec did not match any files: *.zzz',
    ],
    [
      { code: 'PATHSPEC_OUTSIDE_REPO', path: '/etc/passwd' as FilePath },
      'PATHSPEC_OUTSIDE_REPO: pathspec resolves outside repository: passwd',
    ],
    [
      { code: 'PATHSPEC_BEYOND_SYMLINK', path: 'dir/file' as FilePath },
      'PATHSPEC_BEYOND_SYMLINK: pathspec is beyond a symbolic link: file',
    ],
    [{ code: 'INVALID_PATH', path: '/repo-missing' }, 'INVALID_PATH: invalid path: repo-missing'],
    [
      { code: 'NOTHING_TO_COMMIT' },
      'NOTHING_TO_COMMIT: nothing to commit (use allowEmpty: true to commit anyway)',
    ],
    [
      { code: 'EMPTY_COMMIT_MESSAGE' },
      'EMPTY_COMMIT_MESSAGE: commit message is empty (use allowEmptyMessage: true to commit anyway)',
    ],
    [
      { code: 'AUTHOR_UNCONFIGURED' },
      'AUTHOR_UNCONFIGURED: author identity not configured (set ctx.config.user or pass author/committer)',
    ],
    [
      { code: 'BRANCH_EXISTS', name: 'refs/heads/x' as RefName },
      'BRANCH_EXISTS: branch already exists: refs/heads/x',
    ],
    [
      { code: 'BRANCH_NOT_FOUND', name: 'refs/heads/x' as RefName },
      'BRANCH_NOT_FOUND: branch not found: refs/heads/x',
    ],
    [
      { code: 'BRANCH_NOT_FULLY_MERGED', name: 'refs/heads/x' as RefName },
      'BRANCH_NOT_FULLY_MERGED: branch is not fully merged: refs/heads/x',
    ],
    [
      { code: 'TAG_EXISTS', name: 'refs/tags/v1' as RefName },
      'TAG_EXISTS: tag already exists: refs/tags/v1',
    ],
    [
      { code: 'TAG_NOT_FOUND', name: 'refs/tags/v1' as RefName },
      'TAG_NOT_FOUND: tag not found: refs/tags/v1',
    ],
    [{ code: 'INVALID_URL', reason: 'bad' }, 'INVALID_URL: invalid URL: bad'],
    [
      { code: 'BLOCKED_HOST', host: '1.2.3.4', reason: 'private' },
      'BLOCKED_HOST: host blocked: 1.2.3.4 (private)',
    ],
    [{ code: 'TOO_MANY_REDIRECTS', count: 6 }, 'TOO_MANY_REDIRECTS: too many redirects: 6'],
    [
      { code: 'UNSUPPORTED_SCHEME', scheme: 'ftp' },
      'UNSUPPORTED_SCHEME: unsupported URL scheme: ftp',
    ],
    [
      { code: 'TARGET_DIRECTORY_NOT_EMPTY', path: '/foo/repo' as FilePath },
      'TARGET_DIRECTORY_NOT_EMPTY: target directory is not empty: repo',
    ],
    [{ code: 'REMOTE_ADVERTISES_NO_REFS' }, 'REMOTE_ADVERTISES_NO_REFS: remote advertised no refs'],
    [
      { code: 'OCTOPUS_MERGE_FAILED', head: 'b1', reason: 'conflict-before-last-head' },
      'OCTOPUS_MERGE_FAILED: Merge with strategy octopus failed: conflict-before-last-head at b1',
    ],
    [
      { code: 'PUSH_MULTIPLE_UPSTREAMS', branch: 'refs/heads/main' as RefName },
      'PUSH_MULTIPLE_UPSTREAMS: current branch refs/heads/main has multiple upstream branches, refusing to push',
    ],
    [
      { code: 'FAST_FORWARD_MULTIPLE_BRANCHES' },
      'FAST_FORWARD_MULTIPLE_BRANCHES: cannot fast-forward to multiple branches',
    ],
    [
      { code: 'PULL_REBASE_MULTIPLE_BRANCHES' },
      'PULL_REBASE_MULTIPLE_BRANCHES: cannot rebase onto multiple branches',
    ],
    [
      { code: 'PULL_EMPTY_HEAD_MULTIPLE_BRANCHES' },
      'PULL_EMPTY_HEAD_MULTIPLE_BRANCHES: cannot merge multiple branches into empty head',
    ],
    [
      { code: 'PULL_REBASE_UNBORN_INDEX' },
      'PULL_REBASE_UNBORN_INDEX: updating an unborn branch with changes added to the index',
    ],
    [
      { code: 'PULL_DIVERGENT_BRANCHES' },
      'PULL_DIVERGENT_BRANCHES: need to specify how to reconcile divergent branches',
    ],
    [{ code: 'UNRELATED_HISTORIES' }, 'UNRELATED_HISTORIES: refusing to merge unrelated histories'],
    [
      { code: 'NON_FAST_FORWARD', ref: 'refs/heads/main' as RefName, local: OID1, remote: OID2 },
      `NON_FAST_FORWARD: non-fast-forward update for refs/heads/main: local=${OID1} remote=${OID2}`,
    ],
    [
      {
        code: 'PUSH_REJECTED',
        ref: 'refs/heads/main' as RefName,
        reason: 'declined',
        reportStatus: dummyReportStatus,
      },
      'PUSH_REJECTED: push rejected for refs/heads/main: declined',
    ],
    [
      { code: 'MERGE_HAS_CONFLICTS', count: 3, paths: [] },
      'MERGE_HAS_CONFLICTS: merge has unresolved conflicts: 3 files',
    ],
    [
      { code: 'CHECKOUT_OVERWRITE_DIRTY', localChanges: ['a' as FilePath], untracked: [] },
      'CHECKOUT_OVERWRITE_DIRTY: checkout would overwrite uncommitted changes: 1 files',
    ],
    [
      { code: 'REVPARSE_AMBIGUOUS', expression: 'abc1', candidates: [OID1, OID2] },
      'REVPARSE_AMBIGUOUS: revision expression "abc1" is ambiguous (2 candidates)',
    ],
    [
      { code: 'REVPARSE_UNRESOLVED', expression: 'bogus' },
      'REVPARSE_UNRESOLVED: cannot resolve revision: bogus',
    ],
    [{ code: 'EMPTY_PATHSPEC' }, 'EMPTY_PATHSPEC: pathspec is empty (use "." to mean "all paths")'],
    [
      { code: 'OPERATION_IN_PROGRESS', operation: 'merge' },
      'OPERATION_IN_PROGRESS: merge in progress; complete or abort it before running this command',
    ],
    [
      { code: 'NO_OPERATION_IN_PROGRESS', operation: 'merge' },
      'NO_OPERATION_IN_PROGRESS: no merge in progress',
    ],
    [
      { code: 'NO_OPERATION_IN_PROGRESS', operation: 'rebase' },
      'NO_OPERATION_IN_PROGRESS: no rebase in progress',
    ],
    [
      { code: 'NOTHING_TO_SKIP', operation: 'revert' },
      'NOTHING_TO_SKIP: there is nothing to skip; the stopped revert step is already committed',
    ],
    [
      { code: 'MAX_REFSPECS_EXCEEDED', count: 2000, limit: 1024 },
      'MAX_REFSPECS_EXCEEDED: 2000 refspecs exceeds limit 1024',
    ],
    [
      { code: 'REMOTE_NOT_CONFIGURED', remote: 'upstream' },
      'REMOTE_NOT_CONFIGURED: remote not configured: upstream',
    ],
    [{ code: 'REMOTE_EXISTS', remote: 'origin' }, 'REMOTE_EXISTS: remote already exists: origin'],
    [
      { code: 'REMOTE_NAME_INVALID', name: 'bad\\x0Aname', reason: 'has newline' },
      'REMOTE_NAME_INVALID: invalid remote name "bad\\x0Aname": has newline',
    ],
    [
      { code: 'INVALID_OPTION', option: 'cwd', reason: 'must be absolute' },
      'INVALID_OPTION: invalid option: cwd — must be absolute',
    ],
    [
      { code: 'INVALID_OPTION', option: 'cwd', reason: 'bad\\x0Dvalue' },
      'INVALID_OPTION: invalid option: cwd — bad\\x0Dvalue',
    ],
    [
      { code: 'REPOSITORY_DISPOSED' },
      'REPOSITORY_DISPOSED: repository has been disposed; create a new one with openRepository()',
    ],
    [
      { code: 'ADAPTER_UNAVAILABLE', runtime: 'node', reason: 'process.versions missing' },
      'ADAPTER_UNAVAILABLE: adapter unavailable for runtime node: process.versions missing',
    ],
    [
      { code: 'ADAPTER_UNAVAILABLE', runtime: 'browser', reason: 'no\\x07OPFS' },
      'ADAPTER_UNAVAILABLE: adapter unavailable for runtime browser: no\\x07OPFS',
    ],
    [
      { code: 'ADAPTER_UNAVAILABLE', runtime: 'memory', reason: 'k' },
      'ADAPTER_UNAVAILABLE: adapter unavailable for runtime memory: k',
    ],
    [
      { code: 'OBJECT_FORMAT_CONFLICT', requested: 'sha256', declared: 'sha1', source: 'option' },
      'OBJECT_FORMAT_CONFLICT: object format conflict: option requested sha256 but sha1 was declared',
    ],
    [
      { code: 'OBJECT_FORMAT_CONFLICT', requested: 'sha1', declared: 'sha256', source: 'hash' },
      'OBJECT_FORMAT_CONFLICT: object format conflict: hash requested sha1 but sha256 was declared',
    ],
    [
      {
        code: 'WORKING_TREE_FILE_TOO_LARGE',
        path: '/repo/big.bin' as FilePath,
        size: 300,
        limit: 256,
      },
      'WORKING_TREE_FILE_TOO_LARGE: working-tree file too large: big.bin size=300 limit=256',
    ],
    [
      {
        code: 'GITIGNORE_FILE_TOO_LARGE',
        path: '/repo/.gitignore' as FilePath,
        size: 2_000_000,
        limit: 1_048_576,
      },
      'GITIGNORE_FILE_TOO_LARGE: .gitignore too large: .gitignore size=2000000 limit=1048576',
    ],
    [
      {
        code: 'SPARSE_PATTERN_FILE_TOO_LARGE',
        path: '/repo/.git/info/sparse-checkout' as FilePath,
        size: 2_000_000,
        limit: 1_048_576,
      },
      'SPARSE_PATTERN_FILE_TOO_LARGE: sparse-checkout file too large: sparse-checkout size=2000000 limit=1048576',
    ],
    [
      { code: 'SPARSE_DIRECTORY_INVALID', directory: '/src', reason: 'leading-slash' },
      'SPARSE_DIRECTORY_INVALID: invalid sparse directory "/src": leading-slash',
    ],
    [
      { code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'absent' },
      'SPARSE_PATTERNS_UNUSABLE: existing sparse-checkout patterns are absent',
    ],
    [
      { code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'not-cone' },
      'SPARSE_PATTERNS_UNUSABLE: existing sparse-checkout patterns are not-cone',
    ],
    [
      { code: 'HOOK_FAILED', hook: 'pre-commit', exitCode: 1, stderr: 'lint failed' },
      'HOOK_FAILED: hook pre-commit failed with exit code 1',
    ],
    [
      { code: 'CONFIG_KEY_INVALID', key: '.name', reason: 'empty-section' },
      'CONFIG_KEY_INVALID: invalid config key ".name": empty-section',
    ],
    [
      { code: 'CONFIG_KEY_INVALID', key: '1user.name', reason: 'bad-character', position: 0 },
      'CONFIG_KEY_INVALID: invalid config key "1user.name": bad-character at position 0',
    ],
    [
      { code: 'CONFIG_VALUE_INVALID', key: 'user.name', reason: 'control-character', position: 3 },
      'CONFIG_VALUE_INVALID: invalid config value for "user.name": control-character at position 3',
    ],
    [
      { code: 'CONFIG_MULTIPLE_VALUES', key: 'remote.origin.fetch', count: 2, requested: 'read' },
      'CONFIG_MULTIPLE_VALUES: config key "remote.origin.fetch" has 2 values (read requires single)',
    ],
    [
      {
        code: 'CONFIG_MULTIPLE_VALUES',
        key: 'remote.origin.fetch',
        count: 3,
        requested: 'overwrite',
        scope: 'local',
      },
      'CONFIG_MULTIPLE_VALUES: config key "remote.origin.fetch" has 3 values in scope local (overwrite requires single)',
    ],
    [
      { code: 'CONFIG_SECTION_NOT_FOUND', name: 'remote', scope: 'global' },
      'CONFIG_SECTION_NOT_FOUND: config section not found in scope global: remote',
    ],
    [
      { code: 'CONFIG_SCOPE_NOT_AVAILABLE', scope: 'global', reason: 'browser-adapter' },
      'CONFIG_SCOPE_NOT_AVAILABLE: config scope not available: global (browser-adapter)',
    ],
    [
      {
        code: 'CONFIG_SCOPE_NOT_AVAILABLE',
        scope: 'worktree',
        reason: 'worktree-extension-unset',
      },
      'CONFIG_SCOPE_NOT_AVAILABLE: config scope not available: worktree (worktree-extension-unset)',
    ],
    [
      { code: 'CONFIG_SCOPE_NOT_AVAILABLE', scope: 'local', reason: 'repository-not-accepted' },
      'CONFIG_SCOPE_NOT_AVAILABLE: config scope not available: local (repository-not-accepted)',
    ],
    [
      { code: 'CONFIG_SYSTEM_PATH_UNRESOLVED' },
      'CONFIG_SYSTEM_PATH_UNRESOLVED: config system path could not be resolved on this platform',
    ],
    [{ code: 'NO_INITIAL_COMMIT' }, 'NO_INITIAL_COMMIT: you do not have the initial commit yet'],
    [
      { code: 'STASH_NOT_FOUND', index: 2, stackSize: 1 },
      'STASH_NOT_FOUND: stash@{2} is not a valid stash reference (stack size 1)',
    ],
    [
      {
        code: 'STASH_APPLY_WOULD_OVERWRITE',
        paths: ['a' as FilePath, 'b' as FilePath],
        localChanges: ['a' as FilePath],
        untracked: ['b' as FilePath],
      },
      'STASH_APPLY_WOULD_OVERWRITE: cannot apply stash: 2 local change(s) would be overwritten',
    ],
    [
      { code: 'STASH_UNTRACKED_NOT_RESTORED', existing: ['u' as FilePath] },
      'STASH_UNTRACKED_NOT_RESTORED: could not restore untracked files from stash',
    ],
    [
      {
        code: 'STASH_UNTRACKED_NOT_RESTORED',
        existing: ['u' as FilePath],
        blockedAt: 'v' as FilePath,
      },
      'STASH_UNTRACKED_NOT_RESTORED: could not restore untracked files from stash',
    ],
    [
      { code: 'STASH_INDEX_CONFLICT', paths: ['f' as FilePath] },
      'STASH_INDEX_CONFLICT: cannot apply stash: conflicts in index (1 path(s)); try without restoreIndex',
    ],
    [
      { code: 'CONFIG_MISSING_VALUE', key: 'user.name', source: '/repo/.git/config', line: 2 },
      "CONFIG_MISSING_VALUE: missing value for 'user.name' in file '/repo/.git/config' at line 2",
    ],
    [
      {
        code: 'CONFIG_NEGATIVE_LENGTH',
        key: 'merge.log',
        value: '-1',
        source: '/repo/.git/config',
        line: 11,
      },
      'CONFIG_NEGATIVE_LENGTH: merge.log: negative length -1',
    ],
    [
      {
        code: 'CONFIG_UNKNOWN_VALUE',
        key: 'diff.algorithm',
        value: 'bogus',
        source: '/repo/.git/config',
        line: 4,
      },
      "CONFIG_UNKNOWN_VALUE: unknown value for config 'diff.algorithm': bogus",
    ],
    [
      { code: 'INCOMPATIBLE_OPTIONS', options: ['--squash', '--no-ff'] },
      "INCOMPATIBLE_OPTIONS: options '--squash' and '--no-ff' cannot be used together",
    ],
    [
      { code: 'UNKNOWN_MERGE_STRATEGY', strategy: 'x', available: ['octopus', 'ours'] },
      "UNKNOWN_MERGE_STRATEGY: Could not find merge strategy 'x'. Available strategies are: octopus ours.",
    ],
    [{ code: 'UNKNOWN_OPTION', option: '--bogus' }, "UNKNOWN_OPTION: unknown option `bogus'"],
    [
      { code: 'AMBIGUOUS_OPTION', option: '--co', candidates: ['--commit', '--continue'] },
      'AMBIGUOUS_OPTION: ambiguous option: co (could be --commit or --continue)',
    ],
    [{ code: 'UNKNOWN_OPTION', option: '-x' }, "UNKNOWN_OPTION: unknown switch `x'"],
    [
      { code: 'BAD_BRANCH_MERGE_OPTIONS', branch: 'main', reason: 'unclosed quote' },
      'BAD_BRANCH_MERGE_OPTIONS: Bad branch.main.mergeoptions string: unclosed quote',
    ],
    [
      { code: 'UNKNOWN_STRATEGY_OPTION', option: 'bogus' },
      'UNKNOWN_STRATEGY_OPTION: unknown strategy option: -Xbogus',
    ],
    [
      { code: 'MERGE_STRATEGY_FAILED', strategy: 'ort' },
      'MERGE_STRATEGY_FAILED: Merge with strategy ort failed.',
    ],
    [
      { code: 'NO_MERGE_STRATEGY_HANDLED', strategies: ['resolve', 'ort'] },
      'NO_MERGE_STRATEGY_HANDLED: No merge strategy handled the merge.',
    ],
    [
      { code: 'MERGE_DRIVER_MISSING_COMMAND', name: 'x' },
      'MERGE_DRIVER_MISSING_COMMAND: custom merge driver x lacks command line.',
    ],
    [
      {
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'core.loosecompression',
        source: '/repo/.git/config',
        value: '',
        reason: 'invalid unit',
      },
      "CONFIG_BAD_NUMERIC_VALUE: bad numeric config value '' for 'core.loosecompression' in file /repo/.git/config: invalid unit",
    ],
    [
      {
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'core.loosecompression',
        source: '/repo/.git/config',
        value: '2147483648',
        reason: 'out of range',
      },
      "CONFIG_BAD_NUMERIC_VALUE: bad numeric config value '2147483648' for 'core.loosecompression' in file /repo/.git/config: out of range",
    ],
    [
      { code: 'CONFIG_BAD_DATE_VALUE', value: 'not-a-date' },
      "CONFIG_BAD_DATE_VALUE: bad date config value 'not-a-date'",
    ],
    [
      {
        code: 'CONFIG_BAD_DATE_VALUE',
        value: 'bogus',
        key: 'gc.reflogexpire',
        source: '/repo/.git/config',
        line: 9,
      },
      "CONFIG_BAD_DATE_VALUE: bad date config value 'bogus' for 'gc.reflogexpire' in file /repo/.git/config at line 9",
    ],
    [
      {
        code: 'EOL_ROUND_TRIP_UNSAFE',
        path: 'b2' as FilePath,
        loss: 'lf-to-crlf',
        crlf: 0,
        loneLf: 2,
      },
      'EOL_ROUND_TRIP_UNSAFE: LF would be replaced by CRLF in b2',
    ],
    [
      {
        code: 'EOL_ROUND_TRIP_UNSAFE',
        path: 'a/c.txt' as FilePath,
        loss: 'crlf-to-lf',
        crlf: 3,
        loneLf: 1,
      },
      'EOL_ROUND_TRIP_UNSAFE: CRLF would be replaced by LF in a/c.txt',
    ],
    [
      {
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'core.bare',
        source: '/repo/.git/config',
        value: 'maybe',
      },
      "CONFIG_BAD_BOOLEAN_VALUE: bad boolean config value 'maybe' for 'core.bare' in file /repo/.git/config",
    ],
    [
      { code: 'ENV_BAD_BOOLEAN_VALUE', variable: 'GIT_OPTIONAL_LOCKS', value: 'bogus' },
      "ENV_BAD_BOOLEAN_VALUE: bad boolean environment value 'bogus' for 'GIT_OPTIONAL_LOCKS'",
    ],
    [
      {
        code: 'CONFIG_BAD_BOOLEAN_LITERAL',
        key: 'push.gpgsign',
        source: '/repo/.git/config',
        value: 'maybe',
      },
      "CONFIG_BAD_BOOLEAN_LITERAL: invalid value for 'push.gpgsign' in file /repo/.git/config",
    ],
    [{ code: 'EMPTY_COMMIT_SET' }, 'EMPTY_COMMIT_SET: empty commit set passed'],
    [
      {
        code: 'REBASE_TODO_INVALID',
        faults: [
          { line: 2, action: 'pick', revision: 'abc', reason: 'not-a-commit', type: 'tree' },
          { line: 3, action: 'reword', revision: 'def', reason: 'unresolvable' },
        ],
      },
      'REBASE_TODO_INVALID: invalid rebase todo: line 2 (not-a-commit), line 3 (unresolvable)',
    ],
    [
      { code: 'REBASE_TODO_INVALID', faults: [] },
      'REBASE_TODO_INVALID: invalid rebase todo: no commits parsed',
    ],
    [
      { code: 'CANNOT_PICK_NON_COMMIT', revision: 'HEAD:d/f', type: 'blob' },
      "CANNOT_PICK_NON_COMMIT: HEAD:d/f: can't cherry-pick a blob",
    ],
    [{ code: 'BAD_OBJECT', revision: 'x' }, 'BAD_OBJECT: bad object x'],
    [
      { code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision: 'x' },
      'DESCRIBE_NEITHER_COMMIT_NOR_BLOB: x is neither a commit nor blob',
    ],
    [{ code: 'BLAME_NON_COMMIT', revision: 'x' }, 'BLAME_NON_COMMIT: Non commit x?'],
    [
      { code: 'CHECKOUT_NON_COMMIT', revision: 'HEAD^{tree}' },
      "CHECKOUT_NON_COMMIT: Cannot switch branch to a non-commit 'HEAD^{tree}'",
    ],
    [
      { code: 'CHECKOUT_START_POINT_NOT_COMMIT', revision: 'nope', branch: 'side' },
      "CHECKOUT_START_POINT_NOT_COMMIT: 'nope' is not a commit and a branch 'side' cannot be created from it",
    ],
    [
      { code: 'CHECKOUT_DETACH_PATH_ARGUMENT', argument: 'nope' },
      "CHECKOUT_DETACH_PATH_ARGUMENT: git checkout: --detach does not take a path argument 'nope'",
    ],
    [
      { code: 'CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM', value: 'bogus' },
      "CONFIG_UNKNOWN_NEGOTIATION_ALGORITHM: unknown fetch negotiation algorithm 'bogus'",
    ],
    [
      {
        code: 'FSCK_UNKNOWN_MSG_ID',
        msgId: UNKNOWN_FSCK_MSG_ID,
        source: '/repo/.git/config',
        line: 4,
      },
      `FSCK_UNKNOWN_MSG_ID: unhandled fsck message id: ${UNKNOWN_FSCK_MSG_ID} in file /repo/.git/config at line 4`,
    ],
    [
      {
        code: 'FSCK_CANNOT_DEMOTE',
        msgId: FATAL_FSCK_MSG_ID,
        severity: 'ignore',
        source: '/repo/.git/config',
        line: 7,
      },
      `FSCK_CANNOT_DEMOTE: cannot demote ${FATAL_FSCK_MSG_ID} to ignore in file /repo/.git/config at line 7`,
    ],
    [
      {
        code: 'FSCK_SKIP_LIST_UNREADABLE',
        path: '/repo/.git/skip-list',
        reason: 'FILE_NOT_FOUND',
      },
      'FSCK_SKIP_LIST_UNREADABLE: could not open object name list: /repo/.git/skip-list (FILE_NOT_FOUND)',
    ],
    [
      {
        code: 'FSCK_SKIP_LIST_INVALID_NAME',
        name: 'not-an-oid',
        path: '/repo/.git/skip-list',
        line: 2,
      },
      'FSCK_SKIP_LIST_INVALID_NAME: invalid object name: not-an-oid in file /repo/.git/skip-list at line 2',
    ],
    [
      { code: 'CONFIG_BAD_ZLIB_LEVEL', level: 99 },
      'CONFIG_BAD_ZLIB_LEVEL: bad zlib compression level 99',
    ],
    [
      { code: 'CONFIG_BAD_ZLIB_LEVEL', level: -2 },
      'CONFIG_BAD_ZLIB_LEVEL: bad zlib compression level -2',
    ],
    [
      { code: 'BUNDLE_EMPTY', reason: 'no-refs' },
      'BUNDLE_EMPTY: refusing to create empty bundle: no-refs',
    ],
    [
      { code: 'INVALID_SYMMETRIC_RANGE', expression: 'main...t', nonCommits: [] },
      'INVALID_SYMMETRIC_RANGE: invalid symmetric difference expression main...t',
    ],
    [
      { code: 'INVALID_REVISION_RANGE', expression: 'main..t' },
      'INVALID_REVISION_RANGE: invalid revision range main..t',
    ],
    [
      { code: 'COMMIT_PARSE_FAILED', id: OID1 },
      `COMMIT_PARSE_FAILED: could not parse commit ${OID1}`,
    ],
    [
      { code: 'NEED_TWO_COMMIT_RANGES', expression: 'main..main' },
      'NEED_TWO_COMMIT_RANGES: need two commit ranges: main..main is not one',
    ],
    [
      { code: 'BUNDLE_READ_FAILED', path: '/some/path.bundle' },
      "BUNDLE_READ_FAILED: could not open '/some/path.bundle'",
    ],
    [
      { code: 'BUNDLE_BAD_HEADER', path: '/bad.bundle', reason: 'not-a-bundle' },
      "BUNDLE_BAD_HEADER: '/bad.bundle' does not look like a v2 or v3 bundle file",
    ],
    [
      {
        code: 'BUNDLE_BAD_HEADER',
        path: '/bad.bundle',
        reason: 'malformed-header',
        line: '@object-format=sha512',
        length: 22,
      },
      'BUNDLE_BAD_HEADER: unrecognized header: @object-format=sha512 (22)',
    ],
    [
      {
        code: 'BUNDLE_BAD_HEADER',
        path: '/bad.bundle',
        reason: 'unknown-capability',
        capability: 'bogus=1',
      },
      "BUNDLE_BAD_HEADER: unknown capability 'bogus=1'",
    ],
    [
      {
        code: 'BUNDLE_BAD_HEADER',
        path: '/bad.bundle',
        reason: 'unknown-hash-algorithm',
        algorithm: 'sha512',
      },
      'BUNDLE_BAD_HEADER: unrecognized bundle hash algorithm: sha512',
    ],
    [
      { code: 'BUNDLE_UNSUPPORTED_VERSION', version: 3 },
      'BUNDLE_UNSUPPORTED_VERSION: unsupported bundle version 3 for serialization',
    ],
    [
      {
        code: 'BUNDLE_PREREQUISITE_NOT_COMMIT',
        oid: 'a'.repeat(40),
        objectType: 'tree',
      } as unknown as CommandError,
      `BUNDLE_PREREQUISITE_NOT_COMMIT: boundary object ${'a'.repeat(40)} is not a commit (got tree)`,
    ],
    [
      {
        code: 'BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH',
        oid: 'b'.repeat(64),
        bundleAlgorithm: 'sha256',
        localAlgorithm: 'sha1',
      } as unknown as CommandError,
      `BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH: missing mapping of ${'b'.repeat(64)} to sha1`,
    ],
  ];

  describe('Given command error %j', () => {
    describe('When TsgitError(...).message is read', () => {
      it.each(cases)('Then it equals the documented format', (data, expected) => {
        // Arrange & Act
        const sut = new TsgitError(data);

        // Assert
        expect(sut.message).toBe(expected);
      });
    });
  });

  describe('Given the rebaseTodoInvalid error helper', () => {
    describe('When called with a not-a-commit fault and an unresolvable fault whose revision carries a control byte', () => {
      it('Then data carries every fault in order with the revision sanitised', () => {
        // Arrange
        const sut = rebaseTodoInvalid;
        const faults = [
          { line: 1, action: 'pick', revision: 'abc', reason: 'not-a-commit', type: 'tree' },
          { line: 4, action: 'drop', revision: 'x\u001b', reason: 'unresolvable' },
        ] as const;

        // Act
        const result = sut(faults);

        // Assert
        expect(result.data).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [faults[0], { ...faults[1], revision: sanitizeForDisplay('x\u001b') }],
        });
        expect(result.data).not.toEqual(
          expect.objectContaining({ faults: [faults[0], faults[1]] }),
        );
      });
    });
  });

  describe('Given the invalidSymmetricRange error helper', () => {
    describe('When called with an expression carrying a control character', () => {
      it('Then data carries the sanitised expression and each non-commit side', () => {
        // Arrange
        const sut = invalidSymmetricRange;
        const nonCommits = [{ id: OID1, type: 'tree' as const }];

        // Act
        const result = sut('main...t\u001b', nonCommits);

        // Assert
        expect(result.data).toEqual({
          code: 'INVALID_SYMMETRIC_RANGE',
          expression: sanitizeForDisplay('main...t\u001b'),
          nonCommits,
        });
        expect(result.data).not.toEqual(expect.objectContaining({ expression: 'main...t\u001b' }));
      });
    });
  });

  describe('Given the invalidRevisionRange error helper', () => {
    describe('When called with an expression holding a control byte', () => {
      it('Then data carries the sanitised expression', () => {
        // Arrange
        const sut = invalidRevisionRange;

        // Act
        const result = sut('main..t\u001b');

        // Assert
        expect(result.data).toEqual({
          code: 'INVALID_REVISION_RANGE',
          expression: sanitizeForDisplay('main..t\u001b'),
        });
        expect(result.data).not.toEqual(expect.objectContaining({ expression: 'main..t\u001b' }));
      });
    });
  });

  describe('Given the commitParseFailed error helper', () => {
    describe('When called with an id', () => {
      it('Then data carries the id', () => {
        // Arrange
        const sut = commitParseFailed;

        // Act
        const result = sut(OID1);

        // Assert
        expect(result.data).toEqual({ code: 'COMMIT_PARSE_FAILED', id: OID1 });
      });
    });

    describe('When called with what rev-parse had printed', () => {
      it('Then data carries the printed entries', () => {
        // Arrange
        const sut = commitParseFailed;
        const printed = [{ kind: 'object', id: OID1, negated: false }] as const;

        // Act
        const result = sut(OID1, printed);

        // Assert
        expect(result.data).toEqual({ code: 'COMMIT_PARSE_FAILED', id: OID1, printed });
      });
    });
  });

  describe('Given the needTwoCommitRanges error helper', () => {
    describe('When called with an expression holding a control byte', () => {
      it('Then data carries the sanitised expression', () => {
        // Arrange
        const sut = needTwoCommitRanges;

        // Act
        const result = sut('main..main\u001b');

        // Assert
        expect(result.data).toEqual({
          code: 'NEED_TWO_COMMIT_RANGES',
          expression: sanitizeForDisplay('main..main\u001b'),
        });
        expect(result.data).not.toEqual(
          expect.objectContaining({ expression: 'main..main\u001b' }),
        );
      });
    });
  });

  describe('Given the bundleEmpty error helper', () => {
    describe('When called', () => {
      it.each([['no-refs']] as const)('Then data carries reason=%s', (reason) => {
        // Arrange + Act
        const result = bundleEmpty(reason);

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_EMPTY',
          reason,
        });
      });
    });
  });

  describe('Given the bundleReadFailed error helper', () => {
    describe('When called with a path', () => {
      it('Then data contains the sanitised path', () => {
        // Arrange + Assert
        expect(bundleReadFailed('/some/path.bundle').data).toEqual({
          code: 'BUNDLE_READ_FAILED',
          path: '/some/path.bundle',
        });
      });
    });
  });

  describe('Given the bundleBadHeader error helper', () => {
    describe('When called with path /bad.bundle and a reason carrying no extra fields', () => {
      it.each([['not-a-bundle']] as const)('Then data carries reason=%s', (reason) => {
        // Arrange + Act
        const result = bundleBadHeader('/bad.bundle', { reason });

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason,
        });
      });
    });

    describe('When called with reason malformed-header', () => {
      it('Then data carries the offending line and its byte length', () => {
        // Arrange + Act
        const result = bundleBadHeader('/bad.bundle', {
          reason: 'malformed-header',
          line: '@bogus',
          length: 6,
        });

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason: 'malformed-header',
          line: '@bogus',
          length: 6,
        });
      });
    });

    describe('When called with reason unknown-capability', () => {
      it('Then data carries the capability text verbatim', () => {
        // Arrange + Act
        const result = bundleBadHeader('/bad.bundle', {
          reason: 'unknown-capability',
          capability: 'bogus=1',
        });

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason: 'unknown-capability',
          capability: 'bogus=1',
        });
      });
    });

    describe('When called with reason unknown-hash-algorithm', () => {
      it('Then data carries the algorithm value', () => {
        // Arrange + Act
        const result = bundleBadHeader('/bad.bundle', {
          reason: 'unknown-hash-algorithm',
          algorithm: 'sha512',
        });

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason: 'unknown-hash-algorithm',
          algorithm: 'sha512',
        });
      });
    });
  });

  describe('Given the notesAlreadyExist error helper', () => {
    describe('When called with an object oid', () => {
      it('Then data contains the object oid and message contains oid', () => {
        // Arrange & Act
        const result = notesAlreadyExist(OID1);
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'NOTES_ALREADY_EXIST', object: OID1 });
        expect(result.message).toBe(
          `NOTES_ALREADY_EXIST: Cannot add notes. Found existing notes for object ${OID1}. Use '-f' to overwrite existing notes`,
        );
      });
    });
  });

  describe('Given the notesObjectHasNone error helper', () => {
    describe('When called with an object oid', () => {
      it('Then data contains the object oid and message contains oid', () => {
        // Arrange & Act
        const result = notesObjectHasNone(OID1);
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'NOTES_OBJECT_HAS_NONE', object: OID1 });
        expect(result.message).toContain(OID1);
      });
    });
  });

  describe('Given the notesRefOutside error helper', () => {
    describe('When called with a ref outside refs/notes/', () => {
      it('Then data carries the raw ref and the message names it', () => {
        // Arrange & Act
        const result = notesRefOutside('refs/heads/main');
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'NOTES_REF_OUTSIDE', ref: 'refs/heads/main' });
        expect(result.message).toContain('refs/heads/main');
      });
    });
  });

  describe('Given the signingFailed error helper', () => {
    describe('When signerFailed is called with a format and the signer output', () => {
      it('Then data carries code, reason, format and output; message names reason and format', () => {
        // Arrange & Act
        const result = signerFailed('openpgp', 'gpg: no default secret key\n');
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'SIGNING_FAILED',
          reason: 'signer-failed',
          format: 'openpgp',
          output: 'gpg: no default secret key\n',
        });
        expect(result.message).toContain('signer-failed');
        expect(result.message).toContain('openpgp');
      });
    });

    describe('When called with reason "off-node" and no format', () => {
      it('Then data carries only code and reason — no format key', () => {
        // Arrange & Act
        const result = signingFailed('off-node');
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'SIGNING_FAILED', reason: 'off-node' });
        expect(result.message).toContain('off-node');
      });
    });

    describe('When called with reason "unsupported-format" and format "x509"', () => {
      it('Then data carries reason "unsupported-format" and format "x509"', () => {
        // Arrange & Act
        const result = signingFailed('unsupported-format', 'x509');
        // Assert
        expect(result.data).toEqual({
          code: 'SIGNING_FAILED',
          reason: 'unsupported-format',
          format: 'x509',
        });
      });
    });
  });

  describe('Given the pushRefspecUnmatched error helper', () => {
    describe('When called with a url and the unmatched refspecs', () => {
      it('Then data carries code, url and each unmatched destination', () => {
        // Arrange
        const sut = pushRefspecUnmatched;

        // Act
        const result = sut('https://example.com/r.git', [{ dst: 'nope', reason: 'ambiguous' }]);

        // Assert
        expect(result.data).toEqual({
          code: 'PUSH_REFSPEC_UNMATCHED',
          url: 'https://example.com/r.git',
          unmatched: [{ dst: 'nope', reason: 'ambiguous' }],
        });
      });
    });
  });

  describe('Given the pushSourceUnmatched error helper', () => {
    describe('When called with a url and two entries', () => {
      it('Then data carries code, url and each entry in order', () => {
        // Arrange
        const sut = pushSourceUnmatched;

        // Act
        const result = sut('https://example.com/r.git', [
          { src: 'nope', reason: 'no-match' },
          { src: 'dup', reason: 'ambiguous' },
        ]);

        // Assert
        expect(result.data).toEqual({
          code: 'PUSH_SRC_REFSPEC_UNMATCHED',
          url: 'https://example.com/r.git',
          unmatched: [
            { src: 'nope', reason: 'no-match' },
            { src: 'dup', reason: 'ambiguous' },
          ],
        });
      });
    });
  });

  describe('Given the pushNoRefsInCommon error helper', () => {
    describe('When called with a url', () => {
      it('Then data carries code and url', () => {
        // Arrange
        const sut = pushNoRefsInCommon;

        // Act
        const result = sut('https://example.com/r.git');

        // Assert
        expect(result.data).toEqual({
          code: 'PUSH_NO_REFS_IN_COMMON',
          url: 'https://example.com/r.git',
        });
      });
    });
  });

  describe('Given the atomicPushUnsupported error helper', () => {
    describe('When called with a remote name', () => {
      it('Then data carries code and remote', () => {
        // Arrange & Act
        const result = atomicPushUnsupported('origin');
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'ATOMIC_PUSH_UNSUPPORTED', remote: 'origin' });
      });
    });
  });

  describe('Given the signedPushUnsupported error helper', () => {
    describe('When called with a remote name', () => {
      it('Then data carries code and remote', () => {
        // Arrange & Act
        const result = signedPushUnsupported('origin');
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'SIGNED_PUSH_UNSUPPORTED', remote: 'origin' });
      });
    });
  });

  describe('Given the pushDetachedNoRefspec error helper', () => {
    describe('When called', () => {
      it('Then data carries the code', () => {
        // Arrange & Act
        const result = pushDetachedNoRefspec();
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'PUSH_DETACHED_NO_REFSPEC' });
      });
    });
  });

  describe('Given the pushDefaultNothing error helper', () => {
    describe('When called', () => {
      it('Then data carries the code', () => {
        // Arrange & Act
        const result = pushDefaultNothing();
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({ code: 'PUSH_DEFAULT_NOTHING' });
      });
    });
  });

  describe('Given the pushRemoteNotUpstream error helper', () => {
    describe('When called with a remote name and the current branch ref', () => {
      it('Then data carries code, remote, and branch', () => {
        // Arrange & Act
        const result = pushRemoteNotUpstream('pushdef', 'refs/heads/main' as RefName);
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'PUSH_REMOTE_NOT_UPSTREAM',
          remote: 'pushdef',
          branch: 'refs/heads/main',
        });
      });
    });
  });

  describe('Given the pushUpstreamNameMismatch error helper', () => {
    describe('When called with the current branch ref and its differently-named upstream', () => {
      it('Then data carries code, branch, and upstream', () => {
        // Arrange & Act
        const result = pushUpstreamNameMismatch(
          'refs/heads/main' as RefName,
          'refs/heads/other' as RefName,
        );
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'PUSH_UPSTREAM_NAME_MISMATCH',
          branch: 'refs/heads/main',
          upstream: 'refs/heads/other',
        });
      });
    });
  });

  describe('Given the invalidPushDefault error helper', () => {
    describe('When called with a bad value, its source, and its line', () => {
      it('Then data carries code, value, source, and line', () => {
        // Arrange & Act
        const result = invalidPushDefault('bogus', '/abs/.git/config', 9);
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'INVALID_PUSH_DEFAULT',
          value: 'bogus',
          source: '/abs/.git/config',
          line: 9,
        });
      });
    });
  });

  describe('Given the grepLineTooLong error helper', () => {
    describe('When called with a byte length and the decode limit', () => {
      it('Then data carries code, length, and limit', () => {
        // Arrange & Act
        const result = grepLineTooLong(536_870_889, 536_870_888);
        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'GREP_LINE_TOO_LONG',
          length: 536_870_889,
          limit: 536_870_888,
        });
      });
    });
  });

  describe('Given the formatPlaceholderUnsupported error helper', () => {
    describe('When called with a placeholder git does not support in this command', () => {
      it('Then data carries the code, the placeholder and the not-supported reason', () => {
        // Arrange
        const sut = formatPlaceholderUnsupported;

        // Act
        const result = sut('%(count)');

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'FORMAT_PLACEHOLDER_UNSUPPORTED',
          placeholder: '%(count)',
          reason: 'not-supported',
        });
      });
    });

    describe('When called with an unparsable colour placeholder', () => {
      it('Then data carries the unparsable reason', () => {
        // Arrange
        const sut = formatPlaceholderUnsupported;

        // Act
        const result = sut('%C');

        // Assert
        expect(result.data).toEqual({
          code: 'FORMAT_PLACEHOLDER_UNSUPPORTED',
          placeholder: '%C',
          reason: 'unparsable',
        });
      });
    });
  });
});

describe('bundle header detail bound', () => {
  // Bundle bytes are untrusted, so every echoed header detail is sanitized and
  // bounded. Each reason carries its own bounded field, and a reason whose arm
  // stopped bounding would return the caller's bytes verbatim.
  describe('Given a malformed-header line longer than the bound', () => {
    describe('When bundleBadHeader builds the error', () => {
      it('Then the echoed line is truncated to the bound', () => {
        // Arrange
        const oversized = 'x'.repeat(MAX_BUNDLE_DETAIL_IN_ERROR + 50);

        // Act
        const result = bundleBadHeader('/bad.bundle', {
          reason: 'malformed-header',
          line: oversized,
          length: oversized.length,
        });

        // Assert — length reports the ORIGINAL byte count, line is bounded
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason: 'malformed-header',
          line: 'x'.repeat(MAX_BUNDLE_DETAIL_IN_ERROR),
          length: oversized.length,
        });
      });
    });
  });

  describe('Given an unknown-hash-algorithm value longer than the bound', () => {
    describe('When bundleBadHeader builds the error', () => {
      it('Then the echoed algorithm is truncated to the bound', () => {
        // Arrange
        const oversized = 'y'.repeat(MAX_BUNDLE_DETAIL_IN_ERROR + 50);

        // Act
        const result = bundleBadHeader('/bad.bundle', {
          reason: 'unknown-hash-algorithm',
          algorithm: oversized,
        });

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason: 'unknown-hash-algorithm',
          algorithm: 'y'.repeat(MAX_BUNDLE_DETAIL_IN_ERROR),
        });
      });
    });
  });

  describe('Given an unknown-hash-algorithm value carrying control bytes', () => {
    describe('When bundleBadHeader builds the error', () => {
      it('Then the control bytes are escaped', () => {
        // Arrange + Act
        const result = bundleBadHeader('/bad.bundle', {
          reason: 'unknown-hash-algorithm',
          algorithm: 'sha\x00256',
        });

        // Assert
        expect(result.data).toEqual({
          code: 'BUNDLE_BAD_HEADER',
          path: '/bad.bundle',
          reason: 'unknown-hash-algorithm',
          algorithm: 'sha\\x00256',
        });
      });
    });
  });

  describe('Given the timestampOutOfRange error helper', () => {
    describe('When called with a reason, the timestamp and the zone', () => {
      it('Then data carries the code, the reason, the decimal timestamp and the zone', () => {
        // Arrange
        const sut = timestampOutOfRange;

        // Act
        const result = sut('too-large', 9223372036854781207n, 130);

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect(result.data).toEqual({
          code: 'TIMESTAMP_OUT_OF_RANGE',
          reason: 'too-large',
          timestamp: '9223372036854781207',
          zone: 130,
        });
      });
    });
  });
});
