/**
 * git's write of a key into config text (`git_config_set_multivar` with a value).
 */

import { markLength } from '../objects/encoding.js';
import {
  type ConfigEvent,
  type EntrySelection,
  eventsOf,
  keptBefore,
  type Region,
  withLineEnded,
} from './config-events.js';

/** The lines a write may add, without their LF: `header` only for a text without the section. */
export interface EntryLines {
  readonly header: string;
  readonly entry: string;
}

/** The last header or entry of the section written to. */
const lastOfTarget = (events: ReadonlyArray<ConfigEvent>): Region | undefined => {
  let last: Region | undefined;
  for (const event of events) {
    if (event.kind !== 'comment' && event.isTarget) last = event;
  }
  return last;
};

/** `end`, or past the LF there when it ends the line. */
const pastLineEnd = (text: string, end: number): number =>
  text[end] === '\n' && text[end - 1] !== '\n' ? end + 1 : end;

/** Where a text without the section gets it: git puts it before a byte order mark that is alone. */
const newSectionOffset = (text: string): number =>
  text.length === markLength(text) ? 0 : text.length;

const insertedInText = (
  text: string,
  events: ReadonlyArray<ConfigEvent>,
  { header, entry }: EntryLines,
): string => {
  const last = lastOfTarget(events);
  const at = last === undefined ? newSectionOffset(text) : pastLineEnd(text, last.end);
  const added = last === undefined ? `${header}\n${entry}` : entry;
  return `${withLineEnded(text.slice(0, at))}${added}\n${text.slice(at)}`;
};

/** `text` with the entry after the last header or entry of its section, or in a new section. */
export const insertEntryInText = (
  text: string,
  inSection: EntrySelection['inSection'],
  lines: EntryLines,
  source?: string,
): string => {
  // Stryker disable next-line BooleanLiteral: equivalent — an insertion reads only the sections of the events, never which entry is selected.
  const events = eventsOf(text, { inSection, hasKey: () => false }, source);
  return insertedInText(text, events, lines);
};

/** {@link setEntryInText} for a caller that holds the events of `text`. */
export const setEntryAmong = (
  text: string,
  events: ReadonlyArray<ConfigEvent>,
  lines: EntryLines,
): string => {
  for (const event of events) {
    if (event.kind !== 'entry' || !event.isSelected) continue;
    return `${keptBefore(text.slice(0, event.begin))}${lines.entry}\n${text.slice(event.end)}`;
  }
  return insertedInText(text, events, lines);
};

/** `text` with its first selected entry replaced; without one, the entry is inserted. */
export const setEntryInText = (
  text: string,
  selection: EntrySelection,
  lines: EntryLines,
): string => setEntryAmong(text, eventsOf(text, selection), lines);
