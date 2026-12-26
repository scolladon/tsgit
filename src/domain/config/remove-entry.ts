/**
 * git's removal of a key from config text (`git_config_set_multivar` without a value, with
 * its `maybe_remove_section`): offsets into the text, so every byte outside a removed
 * region is copied as it is.
 */
import {
  type ConfigToken,
  markLength,
  scanHeaderPrefix,
  skipGitSpace,
  tokenizeConfigLines,
} from './config-ini.js';

type HeaderToken = Extract<ConfigToken, { kind: 'header' }>;

/** Which entries go: those under a matching header, by their key. */
export interface EntrySelection {
  readonly inSection: (header: HeaderToken) => boolean;
  readonly hasKey: (key: string) => boolean;
}

/** A half-open range `[begin, end)` of offsets into the text. */
interface Region {
  readonly begin: number;
  readonly end: number;
}

/** What git's parser reports, white space left out: the removal only looks at the rest. */
type ConfigEvent =
  | { readonly kind: 'comment' }
  | (Region & { readonly kind: 'section'; readonly isTarget: boolean })
  | (Region & { readonly kind: 'entry'; readonly isRemoved: boolean });

interface Position {
  readonly line: number;
  readonly col: number;
}

/** A text split in lines, with the offset of each one. */
interface Layout {
  readonly lines: ReadonlyArray<string>;
  readonly starts: ReadonlyArray<number>;
}

const layoutOf = (text: string): Layout => {
  const lines = text.split('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  return { lines, starts };
};

/** The first column of a line that holds content, past what `scanned` already covers of it. */
const columnOn = ({ lines }: Layout, line: number, scanned: Position): number =>
  skipGitSpace(lines[line] as string, line === scanned.line ? scanned.col : 0);

const headerRegion = (
  { lines, starts }: Layout,
  { line, col }: Position,
): Region & { readonly endCol: number } => {
  const { endOffset } = scanHeaderPrefix(lines[line] as string, col);
  const start = starts[line] as number;
  return { begin: start + col, end: start + endOffset, endCol: endOffset };
};

/** Places the tokens of one text, which come in its order, at their offsets. */
const eventsOf = (text: string, selection: EntrySelection): ReadonlyArray<ConfigEvent> => {
  const layout = layoutOf(text);
  const events: ConfigEvent[] = [];
  // Several headers and an entry can share a line: each one is after the header before it.
  let scanned: Position = { line: 0, col: markLength(text) };
  let isTarget = false;
  for (const token of tokenizeConfigLines(layout.lines, text.endsWith('\n'))) {
    if (token.kind === 'header') {
      const { line } = token;
      const col = columnOn(layout, line, scanned);
      const { endCol, ...region } = headerRegion(layout, { line, col });
      scanned = { line, col: endCol };
      isTarget = selection.inSection(token);
      events.push({ kind: 'section', isTarget, ...region });
    }
    if (token.kind === 'entry') {
      const col = columnOn(layout, token.startLine, scanned);
      const begin = (layout.starts[token.startLine] as number) + col;
      const end = layout.starts[token.endLine] ?? text.length;
      events.push({
        kind: 'entry',
        isRemoved: isTarget && selection.hasKey(token.key),
        begin,
        end,
      });
    }
    if (holdsComment(token)) events.push({ kind: 'comment' });
  }
  return events;
};

/** A comment on its own line or after a header; one after a value is part of the entry. */
const holdsComment = (token: ConfigToken): boolean =>
  token.kind === 'comment' || (token.kind === 'header' && token.hasComment);

/**
 * Where the section emptied by removing the entry at `at` begins: right after the entry or
 * the other section's header before it. `undefined` where git keeps the header: another entry
 * comes first in the section, or a comment, which may be about it, stands on the way.
 */
const emptiedSectionBegin = (
  events: ReadonlyArray<ConfigEvent>,
  at: number,
  textBegin: number,
): number | undefined => {
  let headerSeen = false;
  for (let i = at - 1; i >= 0; i -= 1) {
    const event = events[i] as ConfigEvent;
    if (event.kind === 'comment') return undefined;
    if (event.kind === 'entry') return headerSeen ? event.end : undefined;
    if (!event.isTarget) return event.end;
    headerSeen = true;
  }
  return textBegin;
};

/**
 * Index of the event after the emptied section: the next header of another section, or the end.
 * `undefined` where git keeps the header: an entry stays, or a comment follows.
 */
const afterEmptiedSection = (
  events: ReadonlyArray<ConfigEvent>,
  at: number,
): number | undefined => {
  const next = events.findIndex(
    (event, index) =>
      index > at &&
      (event.kind === 'comment' ||
        (event.kind === 'section' && !event.isTarget) ||
        (event.kind === 'entry' && !event.isRemoved)),
  );
  if (next === -1) return events.length;
  return (events[next] as ConfigEvent).kind === 'section' ? next : undefined;
};

/** A region to drop, and the index of the first event past it. */
interface Removal extends Region {
  readonly next: number;
}

const removalAt = (
  events: ReadonlyArray<ConfigEvent>,
  at: number,
  entry: Region,
  text: string,
): Removal => {
  const begin = emptiedSectionBegin(events, at, markLength(text));
  const next = afterEmptiedSection(events, at);
  if (begin === undefined || next === undefined) {
    return { begin: entry.begin, end: entry.end, next: at + 1 };
  }
  const following = events[next] as Region | undefined;
  return { begin, end: following?.begin ?? text.length, next };
};

const removalsOf = (events: ReadonlyArray<ConfigEvent>, text: string): ReadonlyArray<Removal> => {
  const removals: Removal[] = [];
  let at = 0;
  while (at < events.length) {
    const event = events[at] as ConfigEvent;
    if (event.kind !== 'entry' || !event.isRemoved) {
      at += 1;
      continue;
    }
    const removal = removalAt(events, at, event, text);
    removals.push(removal);
    at = removal.next;
  }
  return removals;
};

const isLineSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\r';

/** What stays before a removed region: its last line loses its trailing white space and is ended. */
const keptBefore = (text: string): string => {
  let end = text.length;
  while (isLineSpace(text[end - 1])) end -= 1;
  const kept = text.slice(0, end);
  return kept === '' || kept.endsWith('\n') ? kept : `${kept}\n`;
};

/** `text` without the selected entries, and without the headers git drops as they empty. */
export const removeEntriesInText = (text: string, selection: EntrySelection): string => {
  let kept = '';
  let copied = 0;
  for (const { begin, end } of removalsOf(eventsOf(text, selection), text)) {
    kept += keptBefore(text.slice(copied, begin));
    copied = end;
  }
  return kept + text.slice(copied);
};
