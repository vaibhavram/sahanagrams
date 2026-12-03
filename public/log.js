// The play by play's line for a move, as seen by player `me`. Plain JS, so tests can import it.
export function logText(e, me) {
  if (e.t === 'end') return (e.pid === me ? 'You' : e.name) + ' ended the game';
  const mine = e.pid === me;
  const who = mine ? 'You' : e.name;
  const parts = e.stolen.map((s) => {
    if (s.pid === e.pid) return (mine ? 'your own ' : 'their own ') + s.text;
    if (s.pid === me) return 'your ' + s.text;
    return s.name + '’s ' + s.text;
  });
  if (e.t === 'rejected') return who + ' tried ' + (parts.length ? parts.join(' + ') + ' → ' : '') + e.word
    + (e.why === 'form' ? ': ' + (e.note || 'just another form') : e.wasUndone ? ': undone earlier in this game' : ': not in the word list');
  if (!e.stolen.length) return `${who} grabbed ${e.word} from the middle (+${e.pts})`;
  // only their own words: that's extending, not stealing
  if (e.stolen.every((s) => s.pid === e.pid)) return who + ' extended ' + e.stolen.map((s) => s.text).join(' + ') + ' into ' + e.word + ` (+${e.pts})`;
  return who + (mine ? ' turned ' : ' stole ') + parts.join(' + ') + (mine ? ' into ' : ' to make ') + e.word + ` (+${e.pts})`;
}
