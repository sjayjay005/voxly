// Tests for the pasted-text parser.
//
// Terminal output is the hard case, and the case this exists for: hard wrapping, box-drawing
// frames, gutter glyphs and escape sequences all have to come out before a voice sees any of it.
// Loaded the way a browser loads it — a plain script that hangs itself off VX.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.VX = {};
for (const f of ['src/doc/model.js', 'src/doc/plain.js']) new Function(readFileSync(f, 'utf8'))();
const { blocksFromText, lineOf, unframe, isRule } = globalThis.VX.plain;

const texts = (blocks) => blocks.map((b) => b.text);
const kinds = (blocks) => blocks.map((b) => b.kind);
const FURNITURE = /[─-╿⏺⎿]/;

// ---------------------------------------------------------------- lines

test('unframe drops the borders of a framed panel', () => {
  // The padding inside the frame stays; lineOf trims it, the way it trims any line.
  assert.equal(unframe('│ ask me something             │').trim(), 'ask me something');
  assert.equal(unframe('no borders here'), 'no borders here');
});

test('isRule catches decoration and leaves prose alone', () => {
  for (const t of ['────', '===', '...', '│', '+---+---+'])
    assert.ok(isRule(t), `should be a rule: ${JSON.stringify(t)}`);
  assert.ok(!isRule('Done in 4 steps.'));
  assert.ok(!isRule(''), 'a blank line is a blank line, not a rule');
});

test('lineOf strips a gutter glyph but keeps a markdown bullet', () => {
  const said = lineOf('⏺ Ran the tests');
  assert.deepEqual([said.kind, said.text], ['text', 'Ran the tests']);
  assert.equal(lineOf('  ⎿  Read 5 files').text, 'Read 5 files');
  assert.equal(lineOf('$ npm test').text, 'npm test');
  const bullet = lineOf('- the first point');
  assert.deepEqual([bullet.kind, bullet.text], ['item', 'the first point']);
  const numbered = lineOf('2. the second point');
  assert.deepEqual([numbered.kind, numbered.text], ['item', 'the second point']);
});

test('lineOf reads headings and quotes', () => {
  assert.deepEqual([lineOf('## What changed').kind, lineOf('## What changed').text], ['heading', 'What changed']);
  assert.deepEqual([lineOf('> read this aloud').kind, lineOf('> read this aloud').text], ['quote', 'read this aloud']);
});

test('lineOf measures the column the text starts at, not the whitespace', () => {
  assert.equal(lineOf('    indented').indent, 4);
  assert.equal(lineOf('\tindented').indent, 4);
  assert.equal(lineOf('⏺ said').indent, 2, 'past the glyph and its space');
  assert.equal(lineOf('- bulleted').indent, 2);
});

// ---------------------------------------------------------------- blocks

test('hard-wrapped prose becomes one paragraph', () => {
  const blocks = blocksFromText(
    'The service worker owns the one reading session, and every client of it\n' +
    'watches that session rather than holding a document of its own, which is\n' +
    'what lets the audio outlive the tab it started in.'
  );
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].text.startsWith('The service worker owns'));
  assert.ok(blocks[0].text.endsWith('the tab it started in.'));
  assert.ok(!blocks[0].text.includes('\n'));
});

test('a blank line ends a paragraph', () => {
  const blocks = blocksFromText(
    'The first paragraph runs to about this length before it stops, wrapping\n' +
    'once on the way.\n' +
    '\n' +
    'The second paragraph is separate, and should be a block of its own here.'
  );
  assert.equal(blocks.length, 2);
  assert.ok(blocks[1].text.startsWith('The second paragraph'));
});

test('a rule between paragraphs separates them and is never read', () => {
  const blocks = blocksFromText(
    'What the first paragraph has to say about the matter at hand today.\n' +
    '────────────\n' +
    'What the second paragraph has to say about the matter at hand today.'
  );
  assert.equal(blocks.length, 2);
  for (const t of texts(blocks)) assert.ok(!FURNITURE.test(t), `furniture survived: ${t}`);
});

test('escape sequences never reach the voice', () => {
  const blocks = blocksFromText('\u001b[1;32m✔ All 42 tests passed\u001b[0m');
  assert.deepEqual(texts(blocks), ['All 42 tests passed']);
});

test('short lines each stand alone', () => {
  const blocks = blocksFromText(
    'src/doc/model.js\n' +
    'src/doc/plain.js\n' +
    'src/viewer/viewer.js, and the paste box it now carries, is the longest line here\n'
  );
  assert.equal(blocks.length, 3, 'a column of paths is a list, not a paragraph');
});

test('a change of indent ends a paragraph', () => {
  const blocks = blocksFromText(
    'Reading the whole of this paragraph aloud takes a sentence or two of text.\n' +
    '      and this is indented detail underneath it, not a continuation of it.'
  );
  assert.equal(blocks.length, 2);
});

test('a wrapped bullet stays one item', () => {
  const blocks = blocksFromText(
    '- the first point, which has rather a lot to say and so runs past the end of\n' +
    '  the line it started on\n' +
    '- the second point, which is shorter'
  );
  assert.deepEqual(kinds(blocks), ['item', 'item']);
  assert.ok(blocks[0].text.endsWith('the line it started on'));
});

test('a fenced block is read line by line, as written', () => {
  const blocks = blocksFromText(
    'Run this to see it:\n' +
    '```\n' +
    'npm test\n' +
    'npm run check\n' +
    '```\n' +
    'Both should pass.'
  );
  assert.deepEqual(kinds(blocks), ['text', 'code', 'code', 'text']);
  assert.deepEqual(texts(blocks), ['Run this to see it:', 'npm test', 'npm run check', 'Both should pass.']);
});

test('a bulleted list becomes one item per bullet', () => {
  const blocks = blocksFromText('- the first point\n- the second point\n- the third point');
  assert.deepEqual(kinds(blocks), ['item', 'item', 'item']);
  assert.deepEqual(texts(blocks), ['the first point', 'the second point', 'the third point']);
});

test('a pasted CLI session reads as prose, with none of the furniture', () => {
  const blocks = blocksFromText([
    '⏺ Read src/doc/model.js (130 lines)',
    '  ⎿  Read 2 files',
    '',
    '⏺ I added a paste box to the viewer, so terminal output can be read aloud without',
    '  being saved to a file first. The parser drops box borders and gutter glyphs before',
    '  anything reaches the voice.',
    '',
    '╭────────────────╮',
    '│ > what next?             │',
    '╰────────────────╯'
  ].join('\n'));

  const all = texts(blocks).join(' | ');
  assert.ok(!FURNITURE.test(all), `furniture survived: ${all}`);
  assert.ok(texts(blocks).includes('Read src/doc/model.js (130 lines)'));
  assert.ok(texts(blocks).includes('Read 2 files'));
  assert.ok(
    texts(blocks).some((t) => t.startsWith('I added a paste box') && t.endsWith('reaches the voice.')),
    `the wrapped answer should be one paragraph: ${all}`
  );
  assert.ok(texts(blocks).includes('what next?'), "the prompt's own text survives its box");
});

test('nothing in, nothing out', () => {
  for (const t of ['', '   ', '\n\n', '────', null, undefined])
    assert.deepEqual(blocksFromText(t), [], `should be empty: ${JSON.stringify(t)}`);
});
