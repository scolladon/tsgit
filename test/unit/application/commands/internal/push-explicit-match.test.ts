import { describe, expect, it } from 'vitest';
import {
  type LocalPushRefs,
  type MatchedSource,
  matchExplicitPush,
  matchPushSource,
  type SourceMatch,
} from '../../../../../src/application/commands/internal/push-explicit-match.js';
import { parseRefspec } from '../../../../../src/application/commands/internal/refspec.js';

const LOCAL: LocalPushRefs = {
  names: [
    'refs/heads/main',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
    'refs/tags/lt',
  ],
  symrefs: new Map([
    ['HEAD', 'refs/heads/main'],
    ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main'],
  ]),
};
const REMOTE = ['refs/heads/main', 'refs/tags/t0', 'refs/heads/both', 'refs/tags/both'];

const sourceOf = (raw: string): MatchedSource => {
  const match = matchPushSource(raw, parseRefspec(raw), LOCAL);
  if (match.kind === 'matched') return { src: match.src, ref: match.ref };
  if (match.kind === 'fallback') return { src: match.candidate, ref: match.ref };
  throw new Error(`fixture refspec ${raw} is ambiguous`);
};

describe('matchExplicitPush', () => {
  describe.each([
    { raw: 'main:t0', expected: { src: 'refs/heads/main', dst: 'refs/tags/t0' } },
    { raw: 'lt:newname', expected: { src: 'refs/tags/lt', dst: 'refs/tags/newname' } },
    { raw: 'lt', expected: { src: 'refs/tags/lt', dst: 'refs/tags/lt' } },
    { raw: 'main:fresh', expected: { src: 'refs/heads/main', dst: 'refs/heads/fresh' } },
    { raw: 'main:foo/bar', expected: { src: 'refs/heads/main', dst: 'refs/heads/foo/bar' } },
    { raw: 'main:refs/custom/x', expected: { src: 'refs/heads/main', dst: 'refs/custom/x' } },
    { raw: 'HEAD:fresh', expected: { src: 'HEAD', dst: 'refs/heads/fresh' } },
    { raw: 'HEAD', expected: { src: 'HEAD', dst: 'refs/heads/main' } },
    {
      raw: '+origin/main:refs/heads/x',
      expected: { src: 'refs/remotes/origin/main', dst: 'refs/heads/x' },
    },
  ])('Given the refspec $raw', ({ raw, expected }) => {
    describe('When it is matched against the local and remote refs', () => {
      it("Then its sides resolve as git's match_explicit resolves them", () => {
        // Arrange
        const sut = matchExplicitPush;

        // Act
        const result = sut(raw, parseRefspec(raw), sourceOf(raw), LOCAL, REMOTE);

        // Assert
        expect(result).toEqual({ kind: 'matched', ...expected });
      });
    });
  });

  describe.each([
    { raw: 'absent:fresh', expected: { src: 'refs/heads/absent', dst: 'refs/heads/fresh' } },
    {
      raw: 'origin/main:fresh',
      expected: { src: 'refs/remotes/origin/main', dst: 'refs/heads/fresh' },
    },
    { raw: 'origin/HEAD', expected: { src: 'refs/remotes/origin/HEAD', dst: 'origin/HEAD' } },
  ])('Given the refspec $raw, whose side git cannot resolve', ({ raw, expected }) => {
    describe('When it is matched against the local and remote refs', () => {
      it('Then the side git cannot resolve keeps its parsed spelling', () => {
        // Arrange
        const sut = matchExplicitPush;

        // Act
        const result = sut(raw, parseRefspec(raw), sourceOf(raw), LOCAL, REMOTE);

        // Assert
        expect(result).toEqual({ kind: 'matched', ...expected });
      });
    });
  });

  describe('Given a destination naming both a remote branch and a remote tag', () => {
    describe('When it is matched against the remote refs', () => {
      it('Then it is unmatched as ambiguous', () => {
        // Arrange
        const sut = matchExplicitPush;

        // Act
        const result = sut(
          'main:both',
          parseRefspec('main:both'),
          sourceOf('main:both'),
          LOCAL,
          REMOTE,
        );

        // Assert
        expect(result).toEqual({ kind: 'unmatched', dst: 'both', reason: 'ambiguous' });
      });
    });
  });
});

interface SourceRow {
  readonly label: string;
  readonly names: ReadonlyArray<string>;
  readonly raw: string;
  readonly expected: SourceMatch;
}

const matched = (ref: string): SourceMatch => ({ kind: 'matched', src: ref, ref });
const ambiguous = (src: string): SourceMatch => ({ kind: 'ambiguous', src });

const SOURCE_ROWS: ReadonlyArray<SourceRow> = [
  {
    label: 'a branch and a tag of one name, written with a destination',
    names: ['refs/heads/dup', 'refs/tags/dup'],
    raw: 'dup:x',
    expected: ambiguous('dup'),
  },
  {
    label: 'a branch and a tag of one name, written forced',
    names: ['refs/heads/dup', 'refs/tags/dup'],
    raw: '+dup:x',
    expected: ambiguous('dup'),
  },
  {
    label: 'a branch and a tag of one name, written without a destination',
    names: ['refs/heads/dup', 'refs/tags/dup'],
    raw: 'dup',
    expected: ambiguous('dup'),
  },
  {
    label: 'a branch and a remote-tracking ref of one name',
    names: ['refs/heads/dup', 'refs/remotes/dup'],
    raw: 'dup:x',
    expected: matched('refs/heads/dup'),
  },
  {
    label: 'a tag and a remote-tracking ref of one name',
    names: ['refs/tags/dup', 'refs/remotes/dup'],
    raw: 'dup:x',
    expected: matched('refs/tags/dup'),
  },
  {
    label: 'a branch and a one-level ref of one name',
    names: ['refs/heads/dup', 'refs/dup'],
    raw: 'dup:x',
    expected: matched('refs/heads/dup'),
  },
  {
    label: 'a branch named stash and the stash ref',
    names: ['refs/heads/stash', 'refs/stash'],
    raw: 'stash:refs/heads/t',
    expected: matched('refs/heads/stash'),
  },
  {
    label: 'a one-level ref and a tag of one name',
    names: ['refs/dup2', 'refs/tags/dup2'],
    raw: 'dup2:x',
    expected: matched('refs/tags/dup2'),
  },
  {
    label: 'a one-level ref and a remote-tracking ref of one name',
    names: ['refs/dup', 'refs/remotes/dup'],
    raw: 'dup:x',
    expected: matched('refs/remotes/dup'),
  },
  {
    label: 'only a one-level ref of that name',
    names: ['refs/dup'],
    raw: 'dup:x',
    expected: { kind: 'fallback', src: 'dup', candidate: 'refs/dup', ref: 'refs/dup' },
  },
  {
    label: 'only the stash ref',
    names: ['refs/stash'],
    raw: 'stash:refs/heads/t',
    expected: { kind: 'fallback', src: 'stash', candidate: 'refs/stash', ref: 'refs/stash' },
  },
  {
    label: 'a branch named HEAD',
    names: ['refs/heads/HEAD'],
    raw: 'HEAD:refs/heads/y',
    expected: matched('refs/heads/HEAD'),
  },
  {
    label: 'a branch and a tag named HEAD',
    names: ['refs/heads/HEAD', 'refs/tags/HEAD'],
    raw: 'HEAD:refs/heads/y',
    expected: ambiguous('HEAD'),
  },
  {
    label: 'no ref of that name',
    names: ['refs/heads/main'],
    raw: 'nope:x',
    expected: { kind: 'fallback', src: 'nope', candidate: 'refs/heads/nope', ref: undefined },
  },
  {
    label: 'HEAD with no such ref',
    names: ['refs/heads/main'],
    raw: 'HEAD:x',
    expected: { kind: 'fallback', src: 'HEAD', candidate: 'HEAD', ref: undefined },
  },
  {
    label: 'a one-level ref and a deeper ref that does not match',
    names: ['refs/a', 'refs/a/b'],
    raw: 'a',
    expected: { kind: 'fallback', src: 'a', candidate: 'refs/a', ref: 'refs/a' },
  },
];

describe('matchPushSource', () => {
  describe.each(SOURCE_ROWS)('Given $label', ({ names, raw, expected }) => {
    describe('When its source is matched', () => {
      it('Then the verdict is the one git reaches', () => {
        // Arrange
        const sut = matchPushSource;
        const local: LocalPushRefs = { names, symrefs: new Map() };

        // Act
        const result = sut(raw, parseRefspec(raw), local);

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });
});
