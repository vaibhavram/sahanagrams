// Names other people see (guest names, usernames) can't be offensive. Public rooms put names in
// front of strangers, so this is checked everywhere a name is set.
// The check undoes common disguises (F*U*C*K, sh1t, fuuuck) before looking. Words that hide inside
// ordinary names (Scunthorpe, Dickens, Hitchcock, Cassandra) are only matched as whole words.

// anywhere in the name, even inside another word
const ANYWHERE = [
  'fuck', 'fuk', 'fck', 'fvck', 'phuck', 'shit', 'bitch', 'whore', 'slut', 'nigger', 'nigga', 'niga', 'faggot', 'fagot',
  'retard', 'wetback', 'tranny', 'asshole', 'arsehole', 'motherf', 'jizz', 'twat', 'wank', 'dildo', 'pussy', 'penis',
  'vagina', 'porn', 'hitler', 'bastard', 'blowjob', 'handjob', 'cocksuck', 'dickhead', 'bollock', 'clit', 'cunt',
];
// only as a whole word (or the whole name)
const WHOLE = [
  'ass', 'arse', 'dick', 'cock', 'cum', 'tit', 'tits', 'rape', 'rapist', 'fag', 'fags', 'kike', 'spic', 'chink', 'gook', 'coon',
  'dyke', 'paki', 'nazi', 'kkk', 'sex', 'anal', 'piss', 'crap', 'damn', 'hoe', 'hoes', 'kys', 'nonce', 'prick', 'boob', 'boobs',
];
// whole names that contain one of the ANYWHERE words but are fine
const FINE = new Set(['scunthorpe', 'cocktail']);

const LEET = { 0: 'o', 1: 'i', 2: 'z', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g', '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't', '€': 'e' };
const unleet = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[0-9@$!|+€]/g, (c) => LEET[c]);
const squeeze = (s) => s.replace(/(.)\1+/g, '$1'); // fuuuck → fuck

export function badName(name) {
  // punctuation inside a word goes (f*ck, F.U.C.K); spaces split words; runs of single letters join (f u c k)
  const words = unleet(String(name || '')).replace(/[_-]+/g, ' ').replace(/[^a-z\s]+/g, '').split(/\s+/).filter(Boolean);
  const spelled = words.join(' ').match(/\b[a-z](?: [a-z]\b)+/g) || [];
  const cands = [...words, ...spelled.map((s) => s.replace(/ /g, ''))];
  return cands.some((w) => [w, squeeze(w)].some((s) => !FINE.has(s) && (ANYWHERE.some((x) => s.includes(x)) || WHOLE.includes(s))));
}

// Usernames: 3 to 16 letters, numbers or underscores, starting with a letter. Returns an error or ''.
export function usernameProblem(u) {
  if (typeof u !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{2,15}$/.test(u)) return 'Usernames are 3 to 16 letters, numbers or underscores, starting with a letter.';
  if (/^bot_?\d*$/i.test(u)) return 'That name is kept for bots. Try another.';
  if (badName(u)) return 'Please pick a different username.';
  return '';
}
