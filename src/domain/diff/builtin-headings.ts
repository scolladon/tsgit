/**
 * The heading patterns of git's built-in diff drivers, written as `xfuncname` values: one extended
 * pattern a line, `!` for a line that heads nothing.
 */

import type { HeadingRule } from './hunk-heading.js';

/** A space or a tab. */
const WS = '[ \t]';
/** A letter or `_`, then letters, digits and `_`. */
const WORD = '[a-zA-Z_][a-zA-Z0-9_]*';

/** A pattern whose heading starts after the indent and runs to the end of the line. */
const indented = (start: string): string => `^${WS}*((${start}).*)$`;

const extended = (...lines: ReadonlyArray<string>): HeadingRule => ({
  patterns: lines.join('\n'),
  dialect: 'extended',
});

export const BUILTIN_HEADINGS: ReadonlyMap<string, HeadingRule> = new Map([
  [
    'bash',
    extended(
      indented(`${WORD}${WS}*\\(${WS}*\\)`),
      indented(`function${WS}+${WORD}(${WS}*\\(${WS}*\\)|${WS})`),
    ),
  ],
  ['bibtex', extended(`(@[a-zA-Z]+${WS}*\\{?${WS}*[^ \t"@',\\\\#{}~%]*)`)],
  ['css', extended('![:;][[:space:]]*$', '^([:[@.#]?[a-zA-Z0-9_].*)$')],
  ['dts', extended('!;', '!=', indented(`/${WS}*\\{|&?[a-zA-Z_]`))],
  ['elixir', extended(indented(`(def|defp|defmacro|defmodule|defimpl|defprotocol|test)${WS}`))],
  ['html', extended(indented(`<[Hh][1-6](${WS}[^>]*)?>`))],
  ['ini', extended(`^${WS}*\\[[^]]+\\]`)],
  ['markdown', extended(`^ {0,3}#{1,6}${WS}.*`)],
  ['python', extended(indented(`(class|(async${WS}+)?def)${WS}`))],
  ['ruby', extended(indented(`(class|module|def)${WS}`))],
]);
