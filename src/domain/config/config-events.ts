/**
 * What git's config parser reports of a text to its writer (`do_event` in config.c), as offsets
 * into the text: a write copies every byte outside the regions it changes as it is.
 */

import { markLength } from '../objects/encoding.js';
import {
  type ConfigToken,
  scanHeaderPrefix,
  skipGitSpace,
  tokenizeConfigLines,
} from './config-ini.js';

type HeaderToken = Extract<ConfigToken, { kind: 'header' }>;
type EntryToken = Extract<ConfigToken, { kind: 'entry' }>;

/** Which entries a write is about: those under a matching header, by their key. */
export interface EntrySelection {
  readonly inSection: (header: HeaderToken) => boolean;
  readonly hasKey: (key: string) => boolean;
}

/** A half-open range `[begin, end)` of offsets into the text. */
export interface Region {
  readonly begin: number;
  readonly end: number;
}

/** One event of the parser; white space is left out, no writer looks at it. `isTarget` tells
 *  the events of the section written to. */
export type ConfigEvent =
  | { readonly kind: 'comment' }
  | (Region & { readonly kind: 'section'; readonly isTarget: boolean })
  | (Region & {
      readonly kind: 'entry';
      readonly isTarget: boolean;
      readonly isSelected: boolean;
    });

/** A text split in lines, with the offset of each one. */
interface Layout {
  readonly text: string;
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
  return { text, lines, starts };
};

/** Where the content of a line begins, past what `scanned` already covers of the text. */
const beginOn = ({ text, starts }: Layout, line: number, scanned: number): number =>
  skipGitSpace(text, Math.max(starts[line] as number, scanned));

/** git ends an event one character before the one it has just read, and reads CRLF as one. */
const endAt = (text: string, end: number): number => (text.startsWith('\r\n', end) ? end + 1 : end);

const sectionRegion = (layout: Layout, { line }: HeaderToken, scanned: number): Region => {
  const start = layout.starts[line] as number;
  const begin = beginOn(layout, line, scanned);
  const { endOffset } = scanHeaderPrefix(layout.lines[line] as string, begin - start);
  return { begin, end: endAt(layout.text, start + endOffset) };
};

const entryRegion = (layout: Layout, token: EntryToken, scanned: number): Region => ({
  begin: beginOn(layout, token.startLine, scanned),
  end: endAt(layout.text, layout.starts[token.endLine] ?? layout.text.length),
});

/** Places the tokens of one text, which come in its order, at their offsets. A parse error names `source`. */
export const eventsOf = (
  text: string,
  selection: EntrySelection,
  source?: string,
): ReadonlyArray<ConfigEvent> => {
  const layout = layoutOf(text);
  const events: ConfigEvent[] = [];
  // Several headers and an entry can share a line: each one is after the header before it.
  let scanned = markLength(text);
  let isTarget = false;
  for (const token of tokenizeConfigLines(layout.lines, text.endsWith('\n'), source)) {
    if (token.kind === 'header') {
      const region = sectionRegion(layout, token, scanned);
      scanned = region.end;
      isTarget = selection.inSection(token);
      events.push({ kind: 'section', isTarget, ...region });
    }
    if (token.kind === 'entry') {
      const isSelected = isTarget && selection.hasKey(token.key);
      events.push({ kind: 'entry', isTarget, isSelected, ...entryRegion(layout, token, scanned) });
    }
    if (holdsComment(token)) events.push({ kind: 'comment' });
  }
  return events;
};

/** How many entries the selection the events were read with holds. */
export const selectedCount = (events: ReadonlyArray<ConfigEvent>): number =>
  events.filter((event) => event.kind === 'entry' && event.isSelected).length;

/** A comment on its own line or after a header; one after a value is part of the entry. */
const holdsComment = (token: ConfigToken): boolean =>
  token.kind === 'comment' || (token.kind === 'header' && token.hasComment);

const isLineSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\r';

/** `text` with its last line ended. */
export const withLineEnded = (text: string): string =>
  text === '' || text.endsWith('\n') ? text : `${text}\n`;

/** What stays before a region that goes: its last line loses its trailing white space and is ended. */
export const keptBefore = (text: string): string => {
  let end = text.length;
  while (isLineSpace(text[end - 1])) end -= 1;
  return withLineEnded(text.slice(0, end));
};
