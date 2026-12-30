'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { decodeEntities, plainTextOf, withoutControls, withoutElements } = require('../../src/helpers/html-entities');
const { finishes } = require('./finishes');

test('decodeEntities', async (t) => {
  await t.test('a name only Object.prototype knows stays as written', () => {
    const text = 'a &constructor; &Constructor; &toString; b';
    assert.strictEqual(decodeEntities(text), text);
  });

  await t.test('NUL and lone surrogate entities stay as written', () => {
    assert.strictEqual(decodeEntities('a&#0;b'), 'a&#0;b');
    assert.strictEqual(decodeEntities('&#xD800;&#56320;'), '&#xD800;&#56320;');
  });

  await t.test('control and noncharacter entities stay as written', () => {
    const text = '&#1;&#x1F;&#127;&#x80;&#159;&#xFDD0;&#xFDEF;&#xFFFE;&#x1FFFF;&#x10FFFF;';
    assert.strictEqual(decodeEntities(text), text);
  });

  await t.test('tab, line feed, carriage return and their neighbours still decode', () => {
    assert.strictEqual(decodeEntities('&#9;&#10;&#13;&#32;&#160;&#xFDCF;&#xFDF0;&#xFFFD;'),
      '\t\n\r \u00a0\ufdcf\ufdf0\ufffd');
  });
});

// U+202E reverses how the text after it reads; U+2066 opens an isolate; U+0001 is no text at all.
const HIDDEN = 'Site\u202e C\u2066 Re\u0001port &#x202E;draft&#x2066;';
const RTL = '\u05e9\u05dc\u05d5\u05dd\u200f (EAO) \u0645\u0631\u062d\u0628\u0627\u061c\u200e';

test('withoutControls', async (t) => {
  await t.test('drops bidi embeddings, overrides and isolates, and C0, DEL and C1 controls', () => {
    const controls = '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u0000\u0008\u000b\u001f\u007f\u0080\u009f';
    assert.strictEqual(withoutControls(`a${controls}b`), 'ab');
  });

  await t.test('drops tag characters, the word joiner, interlinear annotations and U+180E', () => {
    assert.strictEqual(withoutControls('a\u{e0001}\u{e0041}\u{e007f}\u2060\ufff9\ufffa\ufffb\u180eb'), 'ab');
  });

  await t.test('keeps the zero-width space and soft hyphen that line breaking uses', () => {
    assert.strictEqual(withoutControls('\u0e01\u200b\u0e02 hy\u00adphen'), '\u0e01\u200b\u0e02 hy\u00adphen');
  });

  await t.test('keeps tab, line feed, carriage return, direction marks and joiners', () => {
    const kept = `a\tb\nc\rd ${RTL} \u200c\u200d`;
    assert.strictEqual(withoutControls(kept), kept);
  });
});

test('plainTextOf', async (t) => {
  await t.test('drops bidi and control characters, raw or written as entities', () => {
    assert.strictEqual(plainTextOf(`<p>${HIDDEN}</p>`), 'Site C Report draft');
  });

  await t.test('keeps the direction marks right-to-left text is written with', () => {
    assert.strictEqual(plainTextOf(`<p>${RTL}</p>`), RTL);
    assert.strictEqual(plainTextOf('\u05e9\u05dc\u05d5\u05dd&#x200F; (EAO)'), '\u05e9\u05dc\u05d5\u05dd\u200f (EAO)');
  });

  await t.test('tabs and line breaks still read as one space', () => {
    assert.strictEqual(plainTextOf('a\tb\r\nc &#9; d'), 'a b c d');
  });
});

test('plainTextOf is linear in a long run of tags that never close', () => {
  const module = require.resolve('../../src/helpers/html-entities');
  assert.ok(finishes(module, "m.plainTextOf('<'.repeat(400000))"));
  assert.ok(finishes(module, "m.plainTextOf('<p'.repeat(200000))"));
});

test('withoutElements', async (t) => {
  const names = ['script', 'nav', 'form'];

  await t.test('drops comments and the named elements, whatever their case or attributes', () => {
    assert.strictEqual(
      withoutElements('a<!-- <p> -->b<SCRIPT type="x">if (1 < 2)</script>c<nav><p>menu</p></NAV>d<p>e</p>', names),
      'a b c d<p>e</p>');
  });

  await t.test('keeps an element whose name only starts with a listed one', () => {
    assert.strictEqual(withoutElements('<navy>blue</navy>', names), '<navy>blue</navy>');
  });

  await t.test('keeps the text after an element or comment that never closes', () => {
    assert.strictEqual(withoutElements('a<form>b<nav>c</nav>d<!-- e', names), 'a<form>b d<!-- e');
  });

  await t.test('drops a closed element after one of the same name was dropped', () => {
    assert.strictEqual(withoutElements('<nav>1</nav>a<nav>2</nav>b<nav>c', names), ' a b<nav>c');
  });

  await t.test('is linear in long runs of openings that never close', () => {
    const module = require.resolve('../../src/helpers/html-entities');
    for (const run of ['<script>', '<!--', '<script ', '<script><nav><form>']) {
      for (const end of ['', '>']) {
        const html = `${JSON.stringify(run)}.repeat(100000) + '${end}'`;
        assert.ok(finishes(module, `m.withoutElements(${html}, ['script', 'nav', 'form'])`, 5000), run + end);
      }
    }
  });
});
