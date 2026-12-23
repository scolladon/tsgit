/**
 * The heading patterns of git's built-in diff drivers, written as `xfuncname` values: one extended
 * pattern a line, `!` for a line that heads nothing.
 */

import type { HeadingRule } from './hunk-heading.js';

/** A space or a tab. */
const WS = '[ \t]';
/** Any space character, line-internal ones included. */
const SPACE = '[[:space:]]';
/** A letter or `_`, then letters, digits and `_`. */
const WORD = '[a-zA-Z_][a-zA-Z0-9_]*';

/** The words spelt in letter classes: the dialect has no flag for any case. */
const anyCase = (words: string): string =>
  words.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

/** A pattern whose heading starts after the indent and runs to the end of the line. */
const indented = (start: string): string => `^${WS}*((${start}).*)$`;

const extended = (...lines: ReadonlyArray<string>): HeadingRule => ({
  patterns: lines.join('\n'),
  dialect: 'extended',
});

export const BUILTIN_HEADINGS: ReadonlyMap<string, HeadingRule> = new Map([
  [
    'ada',
    extended(
      `!${WS}(${anyCase('is')}${WS}+(${anyCase('new|separate')})|${anyCase('renames')})(${WS}|$)`,
      indented(`(${anyCase('procedure|function|package|protected|task')})${WS}`),
    ),
  ],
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
  [
    'fortran',
    extended(
      `!^([Cc*]|${WS}*${anyCase('module')}${WS}+${anyCase('procedure')}${WS})`,
      indented(
        `(${anyCase('end')}${WS}+)?(${anyCase('program|module')}|${anyCase('block')}${WS}+${anyCase('data')}` +
          `|([^!'"]*${WS})?(${anyCase('subroutine|function')}))${WS}+[a-zA-Z]`,
      ),
    ),
  ],
  ['fountain', extended(`^(\\.[^.].*|(${anyCase('int|ext|est|int/ext|int\\./ext|i/e')})[. ].*)$`)],
  ['golang', extended(`^${WS}*(func.*|type${WS}.*(struct|interface)(${WS}*\\{)?)`)],
  ['html', extended(indented(`<[Hh][1-6](${WS}[^>]*)?>`))],
  ['ini', extended(`^${WS}*\\[[^]]+\\]`)],
  ['kotlin', extended(indented(`([a-z]+${WS}+)*(fun|class|interface)${WS}`))],
  ['markdown', extended(`^ {0,3}#{1,6}${WS}.*`)],
  ['matlab', extended(`^${SPACE}*((classdef|function)${SPACE}.*)$`, `^((%%%?|##)${SPACE}.*)$`)],
  [
    'pascal',
    extended(
      `^((class${WS}+)?(procedure|function).*)$`,
      '^((constructor|destructor|interface|implementation|initialization|finalization).*)$',
      `^(.*=${WS}*(class|record).*)$`,
    ),
  ],
  ['python', extended(indented(`(class|(async${WS}+)?def)${WS}`))],
  ['ruby', extended(indented(`(class|module|def)${WS}`))],
  [
    'scheme',
    extended(
      '^(\\(.*)$',
      indented(
        '\\(((define|def(struct|syntax|class|method|rules|record|proto|alias)?)[-*/ \t]' +
          '|(library|module|struct|class)[*+ \t])',
      ),
      `^  ?(\\(${anyCase('def')}.*)$`,
    ),
  ],
  ['tex', extended('^(\\\\((sub)*section|chapter|part)\\*?\\{.*)$')],
]);
