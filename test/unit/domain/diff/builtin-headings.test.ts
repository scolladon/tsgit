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
    'ada',
    [
      names('a procedure', 'procedure Foo is'),
      names('a function in any case', '  FUNCTION F', 'FUNCTION F'),
      names('a package', 'package body A is'),
      names('a protected type', 'protected type T'),
      names('a task', 'task\tbody T'),
      names('renames glued to its name', 'function F renamesG'),
      names('new before a semicolon', 'procedure F is new;'),
      names('a longer word than new', 'procedure F is newer'),
      names('is glued to new', 'procedure F isnew G'),
      names('renames inside a name', 'procedure F_renames x'),
      skips('is new', 'function F is  new G;'),
      skips('is separate at the end', 'procedure F IS\tSEPARATE'),
      skips('renames', 'function F Renames G;'),
      skips('a keyword alone', 'procedure'),
      skips('a longer keyword', 'procedurex y'),
      skips('a line starting with with', '  with function F'),
      skips('a keyword after text', 'private task T'),
    ],
  ],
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
    'fortran',
    [
      names('a subroutine', '  SUBROUTINE foo(a)', 'SUBROUTINE foo(a)'),
      names('a typed function', 'real(kind=8) function f'),
      names('a program', 'program p'),
      names('an ended module', 'end  module m'),
      names('a block data', 'Block  Data b'),
      names('module procedure with nothing after it', 'module procedure'),
      names('a longer word than procedure', 'module procedures p'),
      names('an indented asterisk', ' * function f', '* function f'),
      names('an indented C', ' C function f', 'C function f'),
      skips('a C in the first column', 'CHARACTER function f'),
      skips('an asterisk in the first column', '* function f'),
      skips('module procedure and a name', '  Module  Procedure p'),
      skips('an exclamation mark before the keyword', 'x ! function f'),
      skips('an indented comment', '  ! function f'),
      skips('a quote before the keyword', "x ' function f"),
      skips('a double quote before the keyword', 'x " function f'),
      skips('a keyword glued to a word', 'myfunction f'),
      skips('no name led by a letter', 'subroutine _a'),
      skips('end glued to module', 'endmodule m'),
    ],
  ],
  [
    'fountain',
    [
      names('a forced heading', '.x'),
      names('int and a dot', 'INT. HOUSE'),
      names('ext in lower case', 'ext x'),
      names('est', 'EST. A'),
      names('int and ext', 'int/ext. a'),
      names('int dot and ext', 'INT./EXT a'),
      names('i and e', 'I/E. a'),
      skips('two dots', '..x'),
      skips('a dot alone', '.'),
      skips('a keyword alone', 'INT'),
      skips('a keyword and a tab', 'INT\tx'),
      skips('a longer word', 'INTx'),
      skips('an indented heading', ' INT. x'),
      skips('ext and int', 'EXT/INT a'),
    ],
  ],
  [
    'golang',
    [
      names('func', '\tfunc f(a int) {', 'func f(a int) {'),
      names('a longer word led by func', 'funcx y'),
      names('a struct type', 'type A struct  {'),
      names('an interface type', 'type A interface{'),
      names('a type with no brace', 'type\tA struct'),
      names('what follows the brace dropped', 'type A struct { x int }', 'type A struct {'),
      names(
        'the last struct with its brace',
        'type A struct { b interface{ c } }',
        'type A struct { b interface{',
      ),
      names('what follows the word dropped without a brace', 'type A structx {', 'type A struct'),
      skips('a type of another kind', 'type A int'),
      skips('type glued to what follows', 'typestruct {'),
      skips('func after text', 'x func f'),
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
    'kotlin',
    [
      names('fun', 'fun f(a: Int) {'),
      names('a modifier before fun', '  private fun f', 'private fun f'),
      names('class', 'data class A('),
      names('interface', 'sealed\tinterface I'),
      skips('a keyword alone', 'fun'),
      skips('fun with a parenthesis', 'fun('),
      skips('a modifier with a capital', 'Public fun f'),
      skips('a modifier with a hyphen', 'public-api fun f'),
      skips('a longer keyword', 'funx y'),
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
    'matlab',
    [
      names('function', 'function y = f(x)'),
      names('classdef after a form feed', '\f classdef\vA', 'classdef\vA'),
      names('a two-sign section', '%% Title'),
      names('a three-sign section', '%%%\tTitle'),
      names('a hash section', '## Title'),
      skips('four percent signs', '%%%% Title'),
      skips('three hashes', '### T'),
      skips('an indented section', '  %% T'),
      skips('a section with no blank', '%%Title'),
      skips('a keyword alone', 'function'),
      skips('a longer keyword', 'functionx y'),
    ],
  ],
  [
    'pascal',
    [
      names('procedure', 'procedure Foo;'),
      names('a class function', 'class  function B'),
      names('constructor', 'constructor T'),
      names('destructor', 'destructor D'),
      names('interface', 'interface'),
      names('implementation', 'implementation'),
      names('initialization', 'initialization'),
      names('finalization', 'finalization'),
      names('a class declaration', '  T = class(TObject)'),
      names('a record declaration', 'T=record'),
      skips('an indented procedure', '  procedure x'),
      skips('an upper case keyword', 'Procedure x'),
      skips('class before a constructor', 'class constructor C'),
      skips('a packed record', 'T = packed record'),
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
  [
    'scheme',
    [
      names('a parenthesis in the first column', '(x'),
      names('define', '\t(define x', '(define x'),
      names('def and a hyphen', '\t(def-x', '(def-x'),
      names('defstruct', '\t(defstruct x', '(defstruct x'),
      names('defsyntax', '\t(defsyntax x', '(defsyntax x'),
      names('defclass', '\t(defclass x', '(defclass x'),
      names('defmethod', '\t(defmethod x', '(defmethod x'),
      names('defrules', '\t(defrules x', '(defrules x'),
      names('defrecord', '\t(defrecord x', '(defrecord x'),
      names('defproto', '\t(defproto x', '(defproto x'),
      names('defalias', '\t(defalias x', '(defalias x'),
      names('a slash after define', '\t(define/x', '(define/x'),
      names('an asterisk after define', '\t(define*x', '(define*x'),
      names('library', '\t(library x', '(library x'),
      names('module and a plus', '\t(module+ t', '(module+ t'),
      names('struct and an asterisk', '\t(struct*', '(struct*'),
      names('class and a tab', '\t(class\tc', '(class\tc'),
      names('any def after one space', ' (DEF a', '(DEF a'),
      names('any def after two spaces', '  (defun a', '(defun a'),
      skips('another def after a tab', '\t(defun a'),
      skips('def in upper case after three spaces', '   (DEF a'),
      skips('define with nothing after it', '\t(define'),
      skips('a longer module word', '\t(module-x'),
      skips('a form after text', 'x (define y'),
    ],
  ],
  [
    'tex',
    [
      names('a section', '\\section{Intro}'),
      names('a deep subsection', '\\subsubsubsection{a}'),
      names('a starred chapter', '\\chapter*{a}'),
      names('a part', '\\part{a}'),
      skips('a sub chapter', '\\subchapter{a}'),
      skips('two stars', '\\section**{a}'),
      skips('a blank before the brace', '\\section {a}'),
      skips('an indented command', '  \\section{a}'),
      skips('another command', '\\paragraph{a}'),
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
