import { describe, expect, it } from 'vitest';
import { BUILTIN_HEADINGS } from '../../../../src/domain/diff/builtin-headings.js';
import { compileHeading, type LineRule } from '../../../../src/domain/diff/hunk-heading.js';

const utf8 = new TextEncoder();

const ruleOf = (driver: string): LineRule => {
  const rule = BUILTIN_HEADINGS.get(driver);
  const compiled = rule === undefined ? undefined : compileHeading(rule);
  if (compiled?.kind !== 'compiled') throw new Error(`no usable built-in pattern for ${driver}`);
  return compiled.headingOf;
};

interface DriverRow {
  readonly label: string;
  readonly line: string;
  readonly heading: string | undefined;
}

const names = (label: string, line: string, heading: string = line): DriverRow => ({
  label,
  line,
  heading,
});

const skips = (label: string, line: string): DriverRow => ({ label, line, heading: undefined });

const DRIVERS: ReadonlyArray<readonly [driver: string, rows: ReadonlyArray<DriverRow>]> = [
  [
    'bash',
    [
      names('a word with parentheses', 'foo() {'),
      names('blanks around the parentheses', '\t_a1 ( ) {', '_a1 ( ) {'),
      names('function and parentheses', 'function foo () {'),
      names('function and a blank', '  function foo {', 'function foo {'),
      skips('a word alone', 'foo {'),
      skips('function glued to its brace', 'function foo{'),
      skips('a word led by a digit', '1foo() {'),
    ],
  ],
  [
    'bibtex',
    [
      names('an entry and its key', '@article{key,', '@article{key'),
      names('an entry in the middle of a line', 'see @book { k9:x} end', '@book { k9:x'),
      names('a key stopped by a backslash', '@misc{a\\b', '@misc{a'),
      skips('an at sign with no letter', '@{key'),
      names('an entry with no brace', '@article key'),
    ],
  ],
  [
    'css',
    [
      names('a class selector', '.nav {'),
      names('an element selector', 'Body,'),
      names('an attribute selector', '[data-x] {'),
      names('a line led by a digit', '0% {'),
      skips('a declaration', 'color: red;'),
      skips('a line ending in a colon', 'a:'),
      skips('a line ending in a colon and blanks', 'a:  '),
      skips('a line ending in a semicolon and a form feed', 'a;\f'),
      skips('two leading marks', '::root {'),
      skips('an indented selector', '  .nav {'),
    ],
  ],
  [
    'dts',
    [
      names('the root node', '/ {'),
      names('a reference', '&uart0 {'),
      names('an indented node', '\tcpu@0 {', 'cpu@0 {'),
      skips('a property', 'status = "okay";'),
      skips('a line with a semicolon', 'ranges;'),
      skips('a line with an equals sign', 'a = <1'),
      skips('a comment', '/* c */'),
      skips('a line led by a digit', '0 {'),
    ],
  ],
  [
    'elixir',
    [
      names('def', '  def f(x) do', 'def f(x) do'),
      names('defp', 'defp f do'),
      names('defmacro', 'defmacro m do'),
      names('defmodule', 'defmodule A.B do'),
      names('defimpl', 'defimpl P, for: A do'),
      names('defprotocol', 'defprotocol P do'),
      names('test', 'test "it" do'),
      skips('def with a parenthesis', 'def(x)'),
      skips('a longer word', 'defstruct [:a]'),
    ],
  ],
  [
    'html',
    [
      names('a bare heading tag', '  <h1>T</h1>', '<h1>T</h1>'),
      names('a tag with attributes', '<h2 id="a">T</h2>'),
      names('an upper case tag', '<H6>T'),
      skips('a seventh level', '<h7>T</h7>'),
      skips('a longer tag', '<h1a>'),
      skips('a tag after text', 'a <h1>'),
    ],
  ],
  [
    'ini',
    [
      names('a section and nothing after it', '[core] ; c', '[core]'),
      names('an indented section', '\t[a "b"]', '\t[a "b"]'),
      skips('a key', 'name = [a]'),
      skips('an unclosed bracket', '[core'),
      skips('an empty name', '[]'),
    ],
  ],
  [
    'markdown',
    [
      names('a heading', '## Title'),
      names('three leading spaces', '   # T'),
      names('six marks', '###### T'),
      skips('four leading spaces', '    # T'),
      skips('seven marks', '####### T'),
      skips('no blank', '#T'),
      skips('a leading tab', '\t# T'),
    ],
  ],
  [
    'python',
    [
      names('class', 'class A:'),
      names('def', '    def f(a):', 'def f(a):'),
      names('async def', 'async  def f(a):'),
      skips('a decorator', '@dec'),
      skips('async for', 'async for x in y:'),
      skips('def with a parenthesis', 'def(x)'),
    ],
  ],
  [
    'ruby',
    [
      names('class', 'class A < B'),
      names('module', '  module M', 'module M'),
      names('def', 'def f(a)'),
      skips('a longer word', 'define_method :a'),
      skips('class alone', 'class'),
    ],
  ],
];

describe.each(DRIVERS)('Given the built-in %s pattern', (driver, rows) => {
  describe.each(rows)('When it reads $label', ({ line, heading }) => {
    it("Then it gives the driver's heading", () => {
      // Arrange
      const sut = ruleOf(driver);

      // Act
      const result = sut(utf8.encode(`${line}\n`));

      // Assert
      expect(result).toBe(heading);
    });
  });
});

describe('Given a name no built-in driver has', () => {
  describe('When an inherited property is asked for', () => {
    it('Then there is no pattern', () => {
      // Arrange
      const sut = BUILTIN_HEADINGS;

      // Act
      const result = sut.get('constructor');

      // Assert
      expect(result).toBeUndefined();
    });
  });
});
