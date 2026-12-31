/**
 * git's removal of a key from config text (`git_config_set_multivar` without a value, with
 * its `maybe_remove_section`).
 */

import { markLength } from '../objects/encoding.js';
import {
  type ConfigEvent,
  type EntrySelection,
  eventsOf,
  keptBefore,
  type Region,
} from './config-events.js';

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

/** An event that ends the section emptied before it, or keeps its header. */
const isStop = (event: ConfigEvent): boolean => {
  if (event.kind === 'comment') return true;
  return event.kind === 'section' ? !event.isTarget : !event.isSelected;
};

/** For each event, the index of the first stop after it, or the number of events. Computed in one
 *  pass: a text can repeat its headers and values, and each removal asks for its own. */
const stopsAfter = (events: ReadonlyArray<ConfigEvent>): ReadonlyArray<number> => {
  const stops = new Array<number>(events.length);
  let next = events.length;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    stops[i] = next;
    if (isStop(events[i] as ConfigEvent)) next = i;
  }
  return stops;
};

/** A region to drop, and the index of the first event past it. */
interface Removal extends Region {
  readonly next: number;
}

/** What goes with the entry at `at`, whose section ends or goes on at the event `next`. git keeps
 *  the header where an entry stays, or where a comment follows. */
const removalAt = (
  events: ReadonlyArray<ConfigEvent>,
  at: number,
  next: number,
  text: string,
): Removal => {
  const { begin, end } = events[at] as Region;
  const following = events[next];
  const sectionBegin = emptiedSectionBegin(events, at, markLength(text));
  if (sectionBegin === undefined) return { begin, end, next: at + 1 };
  if (following === undefined) return { begin: sectionBegin, end: text.length, next };
  if (following.kind !== 'section') return { begin, end, next: at + 1 };
  return { begin: sectionBegin, end: following.begin, next };
};

const removalsOf = (events: ReadonlyArray<ConfigEvent>, text: string): ReadonlyArray<Removal> => {
  const removals: Removal[] = [];
  const stops = stopsAfter(events);
  let at = 0;
  while (at < events.length) {
    const event = events[at] as ConfigEvent;
    if (event.kind !== 'entry' || !event.isSelected) {
      at += 1;
      continue;
    }
    const removal = removalAt(events, at, stops[at] as number, text);
    removals.push(removal);
    at = removal.next;
  }
  return removals;
};

/** {@link removeEntriesInText} for a caller that holds the events of `text`. */
export const removeEntriesAmong = (text: string, events: ReadonlyArray<ConfigEvent>): string => {
  let kept = '';
  let copied = 0;
  for (const { begin, end } of removalsOf(events, text)) {
    kept += keptBefore(text.slice(copied, begin));
    copied = end;
  }
  return kept + text.slice(copied);
};

/** `text` without the selected entries, and without the headers git drops as they empty. */
export const removeEntriesInText = (
  text: string,
  selection: EntrySelection,
  source?: string,
): string => removeEntriesAmong(text, eventsOf(text, selection, source));
