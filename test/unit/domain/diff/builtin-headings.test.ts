// cspell:words UNITCHECK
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
      names('blanks between the parentheses of a function', 'function foo( ) {'),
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
    'cpp',
    [
      names('a function', 'int f(void)'),
      names('a name led by an underscore', '_x'),
      names('a qualified name', 'Foo::bar()'),
      names('a leading scope', '::foo'),
      names('blanks after a leading scope', '::\t foo'),
      names('a label with text after it', 'label: x'),
      names('a blank before the colon', 'label :'),
      names('a scope right after a word', 'label::x'),
      skips('a label alone', 'public:'),
      skips('a label and blanks', 'signals:  '),
      skips('a label and a line comment', 'label:\t// c'),
      skips('a label and a block comment', 'label: /* c'),
      skips('a label and a form feed', 'label:\f'),
      skips('an indented name', ' Foo::bar()'),
      skips('a single leading colon', ': foo'),
      skips('a scope before a digit', '::1'),
      skips('a name led by a digit', '1x'),
      skips('a brace', '{'),
    ],
  ],
  [
    'csharp',
    [
      names('a method', 'public int F(int a)'),
      names('a method of two names', '  int F (int a)', 'int F (int a)'),
      names('a property', 'int Count {'),
      names('generic names', 'Dictionary<a, b[]> d(x)'),
      names('a name with a letter outside ASCII', 'a é('),
      names(
        'a long run of generics',
        `a b${'<>'.repeat(500)}`,
        `a b${'<>'.repeat(500)}`.slice(0, 80),
      ),
      names('generic names parted by dots', 'A<b>.C<d> E<f>.g<h> i('),
      names('a type after a modifier and a base', 'public class A : B'),
      names('a namespace and a colon', 'namespace N : x'),
      names('the modifier public', 'public class A : B'),
      names('the modifier private', 'private class A : B'),
      names('the modifier protected', 'protected class A : B'),
      names('the modifier internal', 'internal class A : B'),
      names('the modifier static', 'static class A : B'),
      names('the modifier abstract', 'abstract class A : B'),
      names('the modifier sealed', 'sealed class A : B'),
      names('the modifier partial', 'partial class A : B'),
      names('the modifier unsafe', 'unsafe class A : B'),
      names('the type word class', 'class A : B'),
      names('the type word enum', 'enum A : B'),
      names('the type word interface', 'interface A : B'),
      names('the type word struct', 'struct A : B'),
      names('the type word record', 'record A : B'),
      skips('the word do', 'x do y'),
      skips('the word while', 'x while y'),
      skips('the word for', 'x for y'),
      skips('the word foreach', 'x foreach y'),
      skips('the word if', 'x if y'),
      skips('the word else', 'x else y'),
      skips('the word new', 'x new y'),
      skips('the word default', 'x default y'),
      skips('the word return', 'x return y'),
      skips('the word switch', 'x switch y'),
      skips('the word case', 'x case y'),
      skips('the word throw', 'x throw y'),
      skips('the word catch', 'x catch y'),
      skips('the word using', 'x using y'),
      skips('the word lock', 'x lock y'),
      skips('the word fixed', 'x fixed y'),
      skips('a skip word before a parenthesis', 'else if(a b)'),
      skips('a skip word at the end', 'a b else'),
      names('a skip word glued to letters', 'ado x('),
      names('a skip word after a dot', 'a x.default y'),
      skips('one name and a parenthesis', 'F(int a)'),
      skips('a call with a semicolon', 'int F(int a);'),
      skips('a declaration with a semicolon', 'a b;'),
      skips('an assignment', 'a b = c'),
      skips('a comma', 'a b, c'),
      skips('a generic standing alone', 'a <b> c('),
      skips('a dot in a generic', 'a<b.c> d'),
      skips('another modifier', 'readonly class A : B'),
      skips('a namespace after a modifier', 'public namespace N : x'),
      skips('a type word glued to its colon', 'public class:B'),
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
      names('the root node glued to its brace', '/{'),
      names('a reference', '&uart0 {'),
      names('an indented node', '\tcpu@0 {', 'cpu@0 {'),
      skips('a property', 'status = "okay";'),
      skips('a line with a semicolon', 'ranges;'),
      skips('a line with an equals sign', 'a = <1'),
      skips('a comment', '/* c */'),
      names('a sub named outside ASCII', 'sub é {'),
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
    'java',
    [
      names('a method', 'public int f(int a) {'),
      names('generic type words', '  <T> List<T[]> f(a)', '<T> List<T[]> f(a)'),
      names('a type word of marks', 'a? b, _c f ()'),
      names('a class', 'public final class A'),
      names('a hyphenated modifier', 'non-sealed interface I'),
      names('an enum', 'enum E {'),
      names('a record', 'record R(int a)'),
      names('a generic record', 'record R<T> {'),
      names('a skip word later in the line', 'try x('),
      skips('the word catch', '  catch x('),
      skips('the word do', '  do x('),
      skips('the word for', '  for x('),
      skips('the word if', '  if x('),
      skips('the word instanceof', '  instanceof x('),
      skips('the word new', '  new x('),
      skips('the word return', '  return x('),
      skips('the word switch', '  switch x('),
      skips('the word throw', '  throw x('),
      skips('the word while', '  while x('),
      skips('a skip word as a prefix', '  doSomething x('),
      skips('one word and a parenthesis', 'f(a)'),
      skips('a semicolon after the parenthesis', 'int f(a);'),
      skips('a type word led by a digit', '1 f('),
      skips('a name led by a digit', 'a 1f('),
      skips('a capital before class', 'A class B'),
      skips('class with nothing after it', 'class'),
      skips('a letter outside ASCII', 'a é('),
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
    'objc',
    [
      names('an instance method', '- (void)foo:(int)a'),
      names('a class method', '  +(id)x', '+(id)x'),
      names('a pointer type', '- (NSString *)foo'),
      names('a semicolon after a method', '- (a) f;'),
      names('a C function', 'static int f(a)'),
      names('an implementation', '@implementation A'),
      names('an interface', '@interface A : B'),
      names('a protocol', '@protocol\tP'),
      skips('the word do', '  do a b('),
      skips('the word for', '  for a b('),
      skips('the word if', '  if a b('),
      skips('the word else', '  else a b('),
      skips('the word return', '  return a b('),
      skips('the word switch', '  switch a b('),
      skips('the word while', '  while a b('),
      skips('a skip word as a prefix', 'iffy b('),
      skips('a protocol in the type', '- (id<P>)foo'),
      skips('an empty type', '- ()foo'),
      skips('a name led by a digit', '- (a)1f'),
      skips('one word and a parenthesis', 'f('),
      skips('a star between the words', 'int* f('),
      skips('a semicolon after the parenthesis', 'int f();'),
      skips('an indented directive', '  @interface A'),
      skips('a directive alone', '@implementation'),
      skips('another directive', '@end A'),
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
    'perl',
    [
      names('a package', 'package Foo;'),
      names('a heading of documentation', '=head1 T'),
      names('a sub and its brace', 'sub foo {'),
      names('a qualified name', "sub Foo::b'ar"),
      names('a prototype', 'sub max($$) {', '($$)'),
      names('a prototype and attributes', 'sub f ($) :method # c', '($)'),
      names('attributes', 'sub foo : prototype x {'),
      names('a comment', 'sub foo # c'),
      names('the block BEGIN', 'BEGIN {', 'BEGIN'),
      names('the block END', 'END {', 'END'),
      names('the block INIT', 'INIT {', 'INIT'),
      names('the block CHECK', 'CHECK {', 'CHECK'),
      names('the block UNITCHECK', 'UNITCHECK {', 'UNITCHECK'),
      names('the block AUTOLOAD', 'AUTOLOAD {', 'AUTOLOAD'),
      names('the block DESTROY', 'DESTROY {', 'DESTROY'),
      names('a block alone', 'BEGIN'),
      names('a block and a comment', 'END\t# x', 'END'),
      skips('a tab after package', 'package\tFoo'),
      skips('an indented package', '  package x'),
      skips('a longer head level', '=head12 T'),
      skips('two blanks after sub', 'sub  foo {'),
      skips('a declaration', 'sub foo;'),
      skips('a body on the line', 'sub foo { return 1 }'),
      skips('a second parenthesis', 'sub foo(a))'),
      skips('a semicolon in attributes', 'sub foo :a;'),
      skips('a block with a body', 'BEGIN { x'),
    ],
  ],
  [
    'php',
    [
      names('a method', 'public function f($a)'),
      names('a function', 'function f'),
      names('the modifier public', 'public function f'),
      names('the modifier protected', 'protected function f'),
      names('the modifier private', 'private function f'),
      names('the modifier static', 'static function f'),
      names('the modifier abstract', 'abstract function f'),
      names('the modifier final', 'final function f'),
      names('several modifiers', '  private\tstatic  function f', 'private\tstatic  function f'),
      names('a word glued after function', 'functionx'),
      names('a class', 'class A'),
      names('a final class', 'final class A'),
      names('an abstract class', 'abstract class A'),
      names('an enum', 'enum E'),
      names('an interface', 'interface I'),
      names('a trait', '\ttrait T', 'trait T'),
      skips('another modifier', 'readonly function f'),
      skips('function after text', '$x = function () {'),
      skips('two class modifiers', 'final abstract class A'),
      skips('a modifier before enum', 'final enum E'),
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
    'r',
    [
      names('a function after an arrow', 'f <- function(x) {'),
      names('a function after an equals sign', '  g=function', 'g=function'),
      names('a dotted name', 'f.g_2 <- function'),
      names('a name led by a backslash', '\\ <- function'),
      names('a name led by a backtick', '` <- function'),
      skips('a name led by a dot', '.f <- function'),
      skips('a name led by a digit', '1f <- function'),
      skips('a second mark in the name', 'a` <- function'),
      skips('a double arrow', 'f <<- function'),
      skips('a comparison', 'f == function'),
      skips('another value', 'f <- fun'),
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
    'rust',
    [
      names('a public function', 'pub fn f(a: u8) {'),
      names('an indented struct', '  struct S', 'struct S'),
      names('a scoped pub', 'pub(in a::b) fn f'),
      names('a parenthesis opened inside the scope', 'pub(a( fn) fn f'),
      names('an extern function', 'extern "C-unwind" fn f'),
      names('the qualifier async', 'async fn f'),
      names('the qualifier const', 'const fn f'),
      names('the qualifier unsafe', 'unsafe fn f'),
      names('the item struct', 'struct x'),
      names('the item enum', 'enum x'),
      names('the item union', 'union x'),
      names('the item mod', 'mod x'),
      names('the item trait', 'trait x'),
      names('the item fn', 'fn x'),
      names('the item impl', 'impl x'),
      names('the item macro_rules!', 'macro_rules! x'),
      names('a generic after the keyword', 'impl<T> X'),
      skips('a semicolon', 'struct S;'),
      skips('two qualifiers', 'async unsafe fn f'),
      skips('an empty scope', 'pub() fn f'),
      skips('a blank before the scope', 'pub (crate) fn f'),
      skips('extern with no name', 'extern fn f'),
      skips('a keyword and a parenthesis', 'fn(a)'),
      skips('a longer keyword', 'fnx y'),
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
    'swift',
    [
      names('a public function', 'public func f(a: Int) {'),
      names(
        'attributes and words',
        '  @objc(name) @a() final class A',
        '@objc(name) @a() final class A',
      ),
      names('an attribute without parentheses', '@objc func f()'),
      names('the keyword func', 'func x'),
      names('the keyword init', 'init x'),
      names('the keyword deinit', 'deinit x'),
      names('the keyword subscript', 'subscript x'),
      names('the keyword class', 'class x'),
      names('the keyword struct', 'struct x'),
      names('the keyword enum', 'enum x'),
      names('the keyword protocol', 'protocol x'),
      names('the keyword extension', 'extension x'),
      names('the keyword actor', 'actor x'),
      names('init and (', 'init(a)'),
      names('init and ?', 'init?a)'),
      names('init and !', 'init!a)'),
      names('init and <', 'init<a)'),
      skips('a keyword alone', 'init'),
      skips('a longer keyword', 'funcx f'),
      skips('a word with a digit', 'x1 func f'),
      skips('a parenthesis in a word', 'private(set) func f'),
      skips('an attribute after a word', 'public @objc func f'),
      skips('an attribute with no blank', '@a(x)func f'),
      skips('a dotted attribute', '@A.B func f'),
      skips('an attribute led by a digit', '@0 func f'),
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
      const sut = ruleOf;

      // Act
      const result = sut(driver)(utf8.encode(`${line}\n`));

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

const LONG = 2000;
const HEADING_LIMIT = 80;

describe('built-in patterns over a long line', () => {
  describe.each([
    { driver: 'csharp', line: `a a<a> ${'a'.repeat(LONG)},a>` },
    { driver: 'perl', line: `sub a:a${'\t'.repeat(LONG)}{b:a` },
    { driver: 'bibtex', line: `@a${' '.repeat(LONG)}@` },
  ])('Given a line $driver can split in many ways', ({ driver, line }) => {
    describe('When its heading is looked for', () => {
      it('Then it is found', () => {
        // Arrange
        const sut = ruleOf;

        // Act
        const result = sut(driver)(utf8.encode(line));

        // Assert
        expect(result).toEqual(line.slice(0, HEADING_LIMIT).trimEnd());
      });
    });
  });
});
