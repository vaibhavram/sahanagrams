// Rated bot accounts (Vaibhav, 2026-12-03): two bots at every 100 rating points from 400 to 2400, 42 in all.
// They're users like anyone else (a dim_users row, a username, stats, a rating), there to fill games and,
// later, matchmaking. Each one plays at a fixed skill: the dial setting the bot calibration puts at its
// starting rating (skillForElo). From there its rating moves only in games against people, so over time it
// says what that bot is really worth against humans. Bot-against-bot games never move it.
//
// Players see a real-looking username with a "bot" tag (Vaibhav's choice), never a bot passing as a person.
// Each account is keyed by its slot ('1100a'), stored as google_sub 'bot:1100a' (Google's ids are numbers,
// so nobody can sign in as one). If a person already has a name, the bot takes the next spare.

export const BOT_ELO_MIN = 400;
export const BOT_ELO_MAX = 2400;
export const BOT_ELO_STEP = 100;
export const BOTS_PER_STEP = 2;

// first 42 are used in order; the rest are spares for names a person already holds
export const BOT_NAMES = [
  'wren', 'pickle_p', 'juniper22', 'toastyfox', 'marigold', 'oatmilk', 'bramble', 'figgy', 'nutmeg_n',
  'kestrel', 'saffron', 'tidepool', 'lumen', 'quill', 'birchbark', 'mossy', 'pebbles', 'honeycomb',
  'driftwood', 'cobalt7', 'ginger_snap', 'lark', 'sorrel', 'thimble', 'puddle', 'acorn', 'tangerine',
  'minnow', 'fennel', 'wombat', 'parsnip', 'gale', 'ember_9', 'otterly', 'basil', 'larkspur', 'nimbus',
  'quokka', 'tinsel', 'crumpet', 'waffles', 'pippin',
  // spares
  'dandelion', 'harbor', 'ziggy', 'rooky', 'clementine', 'barnacle', 'sprocket', 'mulberry', 'pinecone', 'teacake',
];

export const botSub = (slot) => 'bot:' + slot;

// [{ slot, elo }] for every account, lowest first
export function botSlots() {
  const out = [];
  for (let elo = BOT_ELO_MIN; elo <= BOT_ELO_MAX; elo += BOT_ELO_STEP)
    for (let i = 0; i < BOTS_PER_STEP; i++) out.push({ slot: elo + 'abcdefgh'[i], elo });
  return out;
}
