// cspell:words UNITCHECK ubscript truct xtension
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

/** A pattern whose heading starts after the indent and whose own end is the end of the line. */
const indentedWhole = (rest: string): string => `^${WS}*(${rest})$`;

const extended = (...lines: ReadonlyArray<string>): HeadingRule => ({
  patterns: lines.join('\n'),
  dialect: 'extended',
});

const CSHARP_SKIPPED =
  `!(^|${WS})(do|while|for|foreach|if|else|new|default|return|switch|case|throw|catch|using|lock|fixed)` +
  `($|[ \t(])`;
const CSHARP_NAME_CHAR = '[][[:alnum:]@_.]';
/**
 * A name, with the generic arguments that may stand in it or end it. One pair of brackets spans
 * every pair up to the next dot: two ways to read a `<` would spend the matcher's step budget.
 */
const CSHARP_GENERIC = '<[][[:alnum:]@_<>, \t]+>';
const CSHARP_DOTTED_GENERIC = `[][[:alnum:]@_]*\\.${CSHARP_NAME_CHAR}*${CSHARP_GENERIC}`;
const CSHARP_NAME =
  `${CSHARP_NAME_CHAR}+` + `(${CSHARP_GENERIC}(${CSHARP_DOTTED_GENERIC})*${CSHARP_NAME_CHAR}*)?`;
const CSHARP_NAMES = `(${CSHARP_NAME}${WS}+)+${CSHARP_NAME}`;
const CSHARP_MODIFIERS =
  '(public|private|protected|internal|static|abstract|sealed|partial|unsafe)';
const CSHARP_DECLARATIONS = [
  indentedWhole(`${CSHARP_NAMES}${WS}*\\([^;]*`),
  indentedWhole(`${CSHARP_NAMES}[^;=:,()]*`),
  indented(`(${CSHARP_MODIFIERS}${WS}+)*(class|enum|interface|struct|record)${WS}`),
  indented(`namespace${WS}`),
];

const JAVA_SKIPPED = `!^${WS}*(catch|do|for|if|instanceof|new|return|switch|throw|while)`;
const JAVA_TYPE = indented(`([a-z-]+${WS}+)*(class|enum|interface|record)${WS}`);
/** A word of a return type or a modifier, generics and arrays included. */
const JAVA_TYPE_WORD = '[a-zA-Z_<>&][][a-zA-Z0-9_<>&?.,]*';
const JAVA_METHOD = indentedWhole(`(${JAVA_TYPE_WORD}${WS}+)+${WORD}${WS}*\\([^;]*`);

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
  ['cpp', extended(`!^${WORD}:${SPACE}*($|/[/*])`, `^((::${SPACE}*)?[a-zA-Z_].*)$`)],
  ['csharp', extended(CSHARP_SKIPPED, ...CSHARP_DECLARATIONS)],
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
  ['java', extended(JAVA_SKIPPED, JAVA_TYPE, JAVA_METHOD)],
  ['kotlin', extended(indented(`([a-z]+${WS}+)*(fun|class|interface)${WS}`))],
  ['markdown', extended(`^ {0,3}#{1,6}${WS}.*`)],
  ['matlab', extended(`^${SPACE}*((classdef|function)${SPACE}.*)$`, `^((%%%?|##)${SPACE}.*)$`)],
  [
    'objc',
    extended(
      `!^${WS}*(do|for|if|else|return|switch|while)`,
      `^${WS}*([-+]${WS}*\\(${WS}*[a-zA-Z_][a-zA-Z0-9_* \t]*\\)${WS}*[a-zA-Z_].*)$`,
      indentedWhole(`(${WORD}${WS}+)+${WORD}${WS}*\\([^;]*`),
      `^(@(implementation|interface|protocol)${WS}.*)$`,
    ),
  ],
  [
    'pascal',
    extended(
      `^((class${WS}+)?(procedure|function).*)$`,
      '^((constructor|destructor|interface|implementation|initialization|finalization).*)$',
      `^(.*=${WS}*(class|record).*)$`,
    ),
  ],
  [
    'perl',
    extended(
      '^package .*',
      '^=head[0-9] .*',
      // The prototype is the first group: it alone heads the line that has one.
      `^sub [[:alnum:]_':]+${WS}*(\\([^)]*\\))?${WS}*(:[^;#]*)?(\\{${WS}*)?(#.*)?$`,
      `^(BEGIN|END|INIT|CHECK|UNITCHECK|AUTOLOAD|DESTROY)${WS}*(\\{${WS}*)?(#.*)?$`,
    ),
  ],
  [
    'php',
    extended(
      indented(`((public|protected|private|static|abstract|final)${WS}+)*function`),
      indented(`((final|abstract)${WS}+)?class|enum|interface|trait`),
    ),
  ],
  ['python', extended(indented(`(class|(async${WS}+)?def)${WS}`))],
  ['r', extended(indented(`[A-z][a-zA-Z0-9_.]*${WS}*(<-|=)${WS}*function`))],
  ['ruby', extended(indented(`(class|module|def)${WS}`))],
  [
    'rust',
    extended(
      `^${WS}*((pub(\\([^)]+\\))?${WS}+)?((async|const|unsafe|extern${WS}+"[^"]+")${WS}+)?` +
        `(struct|enum|union|mod|trait|fn|impl|macro_rules!)[< \t][^;]*)$`,
    ),
  ],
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
  [
    'swift',
    extended(
      indented(
        `(@[a-zA-Z_][a-zA-Z0-9_]*(\\([^()]*\\))?${WS}+)*([a-z]+${WS}+)*` +
          // Words sharing a first letter are factored: a long run of blanks is retried at each of them.
          '(func|init|deinit|s(ubscript|truct)|class|e(num|xtension)|protocol|actor)[ \t(?!<]',
      ),
    ),
  ],
  ['tex', extended('^(\\\\((sub)*section|chapter|part)\\*?\\{.*)$')],
]);

/** Whether `diff=<name>` finds one of git's built-in drivers, which needs no config. */
export const isBuiltinDriver = (name: string): boolean => BUILTIN_HEADINGS.has(name);
