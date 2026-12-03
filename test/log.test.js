// The play by play's wording (public/log.js, shared with the browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import { logText } from '../public/log.js';

const claim = (pid, name, word, stolen = []) => ({ t: 'claim', pid, name, word, pts: word.length - 2, stolen });
const w = (pid, name, text) => ({ pid, name, text });

test('extending your own word says extended, not stole', () => {
  const e = claim('b', 'Sahana', 'GRAIN', [w('b', 'Sahana', 'RAIN')]);
  assert.equal(logText(e, 'a'), 'Sahana extended RAIN into GRAIN (+3)');
  assert.equal(logText(e, 'b'), 'You extended RAIN into GRAIN (+3)');
});

test('grabs and steals keep their wording', () => {
  assert.equal(logText(claim('a', 'Vaibhav', 'RAIN'), 'b'), 'Vaibhav grabbed RAIN from the middle (+2)');
  const steal = claim('b', 'Sahana', 'GRAIN', [w('a', 'Vaibhav', 'RAIN')]);
  assert.equal(logText(steal, 'a'), 'Sahana stole your RAIN to make GRAIN (+3)');
  assert.equal(logText(steal, 'c'), 'Sahana stole Vaibhav’s RAIN to make GRAIN (+3)');
  assert.equal(logText(steal, 'b'), 'You turned Vaibhav’s RAIN into GRAIN (+3)');
  // someone else's word plus your own is still a steal
  const both = claim('b', 'Sahana', 'CATRAINS', [w('a', 'Vaibhav', 'CAT'), w('b', 'Sahana', 'RAIN')]);
  assert.equal(logText(both, 'c'), 'Sahana stole Vaibhav’s CAT + their own RAIN to make CATRAINS (+6)');
});

test('turned-down guesses say why: not in the list, undone earlier, or just another form', () => {
  const rej = (extra) => ({ t: 'rejected', pid: 'b', name: 'Sahana', word: 'RAINS', stolen: [{ pid: 'a', name: 'Vaibhav', text: 'RAIN' }], ...extra });
  assert.equal(logText(rej({ why: 'form', note: 'just another form of RAIN' }), 'c'), 'Sahana tried Vaibhav’s RAIN → RAINS: just another form of RAIN');
  assert.equal(logText(rej({ why: 'list' }), 'a'), 'Sahana tried your RAIN → RAINS: not in the word list');
  assert.equal(logText(rej({ why: 'list', wasUndone: true }), 'a'), 'Sahana tried your RAIN → RAINS: undone earlier in this game');
});
