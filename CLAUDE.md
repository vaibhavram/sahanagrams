# Sahanagrams

A Bananagrams variant invented by Vaibhav and friends, named after their friend Sahana. Goal: a real online multiplayer web app that friends join with a game code or link.

`prototype/game-prototype.dc.html` is a working single-player prototype built on a Claude design canvas. It uses that canvas's component format (`<x-dc>`, `{{holes}}`, `<sc-if>`, `<sc-for>`, `class Component extends DCLogic`), so it will NOT run as a normal web page. Treat it as the spec for look, flow and game logic, and port it to a real app. Almost all of the game logic is in its `<script type="text/x-dc">` block, written as plain JS.

## Rules (all confirmed by Vaibhav)

- Tiles: the standard Bananagrams distribution, 144 tiles: A13 B3 C3 D6 E18 F3 G4 H3 I12 J2 K2 L5 M3 N8 O11 P3 Q2 R9 S6 T9 U6 V3 W3 X2 Y3 Z2.
- Players take turns flipping one face-down tile into the centre pool.
- Anyone can claim a word at any time by typing it. Nobody waits for their turn to claim.
- A word scores its length minus 2. The minimum length is 3 letters (a host setting can raise it).
- A claimed word moves to the claimer's area. The claimer flips next. Otherwise the flip turn rotates.
- Stealing: a word can be built from the pool plus one or more WHOLE words already on the table, anyone's including your own. Partial words can't be used.
  - A steal must add at least one pool tile.
  - No tapping needed: the player just types the word and the server picks how it's made (below). Tapping words to pick a steal was removed (Vaibhav, 2026-12-02: nobody used it); before that it was optional, and before that required. The `claim` action still takes an optional `selected` list of word ids that forces that steal, used only by tests.
  - Of all the ways to make the word (middle tiles alone, or whole table words plus at least one middle tile), the server picks the one best for the claimer (Vaibhav, 2026-12-02; `bestWay` in `lib/rules.js`, the claimer's id comes in as `opts.pid`), in this order: 1. the fewest points of the claimer's own words used up; 2. the most points taken from other players, so stealing someone's RAIN for GRAIN beats taking G R A I N from the middle (this replaced "middle first, then the steal that takes the most table letters"); 3. taking from whoever's ahead (the highest total of the owners' scores, one per word taken): two players hold OOZE, someone says SNOOZE, the leader loses theirs; 4. at random. Bots don't go through this: they steal the word they noticed.
  - A steal can't just inflect the stolen word: no plurals or tenses (COVER → COVERED, SHIRK → SHIRKING, -ER/-EST comparatives).
  - A steal can't just make a related form: WORK → WORKER, KIND → KINDLY.
  - Or an alternate spelling (Vaibhav, 2026-12-02): CHIMERA → CHIMAERA, HONOR → HONOUR, REALIZE → REALISE, with all their forms. Blocked by the related-forms setting: `build_words.py` writes each SCOWL spelling-variant block (lemmas listed together with variant markers) as a `~` group, 3,301 of them.
  - Adding letters that make a genuinely different word is fine: COVE → COVER.
- The game ends when the bag is empty and nobody can make a word. The prototype checks this automatically and also has a manual "End it" button.

## Host settings (more coming after playtesting)

Words allowed (everyday or full list) · shortest word (3/4/5) · block plurals and tenses (on/off) · block related forms (on/off) · bag (full 144 or half 79) · auto-flip if the flipper stalls (Never/10/30 s, default 10 s since 2026-11-30, a toggle like shortest word; 20 s was dropped 2026-11-29, old rooms keep it until the host changes it) · end the game 10/20/30 s after the last tile is flipped (default 10). Bot strength isn't a game setting: each bot has its own (below).

Claim animation (`useClaimAnimation` in `public/app.js`): every player sees it for every claim.
- Grab from the middle: the tiles fly from the pool into the new word.
- Steal or extending your own word: the old word's tiles and the new tiles gather above the new word's spot in their old order (HOOP + Y E), then slide into the new order (PHOOEY).
- Claim log entries carry `wid` (the new word's id) and `stolen[].wid` so browsers know which tiles moved.
- Skipped when the browser asks for reduced motion.

Undo and accept (only while paused; Vaibhav, 2026-11-29). Any move that can be overturned in isolation, without changing a move made since, gets a button in the play by play. Anyone playing can press it, after a confirm prompt. The server decides which (`canUndo`/`canAccept` in `lib/rules.js`) and sends `undo`/`accept` flags on log entries.
- Undo: any claim whose word is still on the table as it was made (nobody has stolen it since). The word leaves the claimer, stolen words go back to their owners (same ids), and the pool tiles return. The flip turn goes back too only if nothing was flipped or claimed since. The log line stays, crossed out with "undone by X". Claim entries store `took`, `prevFlipper` and `flips` (tiles flipped so far) for this. Before this change only the latest claim could be undone.
- Rejected words: a claim turned down only because the word isn't in the word list (it was otherwise a fine move, checked with `resolveClaim(..., { anyWord: true })`) is logged as `t: 'rejected'` ("Sahana tried VGUN: not in the word list", dashed outline). Claims that fail for any other reason aren't logged. Saying the same word again moves its entry to the top instead of adding another.
- Accept: a rejected word can be accepted while the letters it needs are still in the middle and any words it would steal are still on the table untouched. It becomes a normal claim for whoever said it, in the rejected line's place, marked "accepted by X", and can itself be undone. Each game keeps its own changes to the word list (Vaibhav, 2026-11-30): an accepted word counts for the rest of the game (`game.allowed`), and an undone word, even one the word list has, doesn't (`game.banned`). The latest call wins: accepting a banned word lifts the ban, and undoing it bans it again. `gameWord()` checks claims, and the word searches (bots, end check, missed word) skip banned words. Saying a banned word is turned down with "undone earlier in this game", logged so it can be accepted again. The flip turn moves to the claimer only if nothing was flipped since.

Word history (Vaibhav, 2026-11-30): tapping any word on the table opens (watchers: any time, including during play; players: while paused and after the game ends) a popup showing how it was made, oldest first: "You made LICK from the middle", then each steal or extension ("Sahana stole your LICK + U E R → LUCKIER"), with each step's tiles and the ones from the middle marked yellow (no legend for that; Vaibhav took it out). Words stolen together fold into the one timeline. Esc, the × or a click outside closes it, and so does resuming. The end screen says "Tap any word to see how it was made." During play, tapping a word does nothing for players (tap-to-steal was removed 2026-12-02); hovering or pressing and holding it still reacts.
- Definitions (Vaibhav, 2026-12-02): the popup shows the word in big tiles, then its definition (`Definition` in app.js, in a cream box: part of speech in italics, numbered senses, "A form of RAIN" when the definition is the base word's; a shimmer while loading; "No definition for X in our dictionary." when there's none), then "How it was made". The `define` action looks the word up in `data/defs.db` (SQLite, opened read-only on first use, about 8 MB on disk and next to nothing in memory). Browsers keep each lookup for the page's life.
  - `data/defs.db` is built by `python3 scripts/build_defs.py <english-wordnet/src/yaml>` from Open English WordNet (no API, no per-lookup cost): up to 3 senses, at most 2 per part of speech, the part of speech with the most senses first. A word WordNet lacks (RAINS, GEESE) points at the shortest member of its inflection family that WordNet has (RAIN, GOOSE). Rebuild it whenever `data/words.json` changes. About 110k of 178k words have one, and 96% of everyday words; the rest are mostly newer words WordNet lacks (cardio, geeky) and rare full-list words (QI, ZA).
- `game.origins` (set in `commit`) maps each word id to { word, pid, name, mid (middle letters in word order), from: [{wid, text, pid, name}] }. It's kept for the whole game, independent of the 40-entry play by play, and survives undo. Watchers' copy of the state always has it; players' only while paused or once the game is over (`snapshot(room, forWatchers)`; `changed` builds each copy once). Words made before this existed show "made before word histories were kept".

How to play (Vaibhav, 2026-11-30): five cards in a modal (`HowTo` in `public/app.js`), opened from a "How to play" link at the bottom of the home card and a "?" button at the left of the game header's controls. Copy Vaibhav approved:
1. Take turns flipping tiles into the middle. / On your turn, press Enter to flip. (animated: tiles flip from the bag, R A N I, with the turn dot moving between You and Sahana)
2. See a word? Type it out! / No need to wait for your turn. The first one to type it wins it. Words need 3 or more letters. (animated: RAIN typed, tiles fly to Your words, "You flip next.")
3. Make a longer word from someone’s whole word plus tiles from the middle. It’s yours now. / Just type the new word; the game works out what you’re stealing. (animated: Sahana's RAIN + G → your GRAIN, gathering then sliding like the real steal animation)
4. A steal has to change the word, not just add an ending. (still: RAINS ✗ just a plural, RAINED ✗ just a tense, GRAIN ✓ a new word; "The host can turn these limits off.")
5. Each word scores its length minus 2. / Steal long words, and keep yours from getting stolen. (still: CAT 1, RAIN 2, GRAIN 3) Last button "Let’s play".
Vaibhav dropped a sixth card about the end countdown and pause/undo/accept. Animations are frame timelines (`DEMOS`, `timeline`) on a fixed 460×200 stage scaled to fit; with reduced motion each shows its last frame. Opening it mid-game doesn't pause ("The game keeps going."), and while it's open the game's keys (Space, typing, Enter) are ignored; arrows step, Esc closes.

Sound: every flipped tile plays a short bell "ding" (`ding()` in `public/app.js`, made with Web Audio, no sound file). It only plays after the person has clicked or pressed a key on the page, because browsers require that. A speaker button in the game header turns sound off or on for that browser (`sg:sound` in localStorage).

Game header (right side): sound toggle, pause/resume as pause and play icons (players only), a restart icon (host), then Back to lobby (host) or Leave. The game code isn't shown during the game (Vaibhav removed it); it's in the lobby.

Bot level: each bot's card shows its level (Easy, Normal or Hard) as a small tag after its name (Vaibhav, 2026-11-30).

Play by play wording (`logText` in `public/log.js`, plain JS so `test/log.test.js` can import it): "grabbed X from the middle", "stole Y's X to make Z" ("You turned … into …" for your own steals), and "extended X into Y" when every word used was the claimer's own (Vaibhav, 2026-12-02: building on your own word isn't stealing).

Messages under the word bar (Vaibhav's audit, 2026-12-02): pressing Enter with an empty box when you can't flip (not your turn, the turn just moved, bag empty, paused, over) shows nothing and does nothing. Every reason a typed word is turned down keeps its message (too short, not in the list, undone earlier, missing letters, can't be made, just another form, and the tapped-steal ones), and a made word shows "GRAIN! +3. You flip next."

Emoji reactions (Vaibhav, 2026-12-02), like reacting to a message in a chat. 👏 Applause, 😮 Wow, ❤️ Love, 😠 Angry; anyone (players and watchers) can react to any word made this game, their own included, one of each emoji per person.
- On the table: hovering a word (playing or paused) shows a small + at its top right that opens a picker above it (on a card's leftmost word, to the right, so it isn't cut off). On touch screens there's no +: press and hold a word (450 ms). Nothing stays on the word (Vaibhav turned down pills under it): when anyone adds a reaction, three copies of the emoji float up from the word for about a second (`burst` in app.js; from its play-by-play line if the word isn't on the table; skipped with reduced motion).
- The reactions live with the move, not the tiles (Vaibhav chose this so a stolen word's reactions don't carry to the new word): each claim's play-by-play line ends with its word's reactions as pills (yours outlined, hover for who, tap to add or take back yours) and a + on hover (always on touch screens) that opens the four inline (`ReactBar`). The word history popup shows each step's own reactions the same way.
- Server: the `react` action toggles (or sets with `on`) the person's id in `g.reacts[wid][clap|wow|heart|angry]` for any word made this game (on the table, in `g.origins` or the play by play), 20 per person per 10 s. Kept for the whole game, so an undone steal brings the old word back with its reactions. Not logged to telemetry.

Turn indicator: an orange dot next to the flipper's name in their card (Vaibhav's choice, replacing a "Flipping" badge).

Highlights: the most recently flipped tile and the most recently made word (not undone) have yellow tiles.

Pause: anyone in the game can pause or resume, with the Pause button or Space (it works inside the word bar too, since words never contain spaces). Key hints (Enter, Space) show under the word bar, except on touch-only devices. While the game is paused, nothing can be flipped or claimed, bots and auto-flip stop, and the middle tiles are sent face down so nobody can keep looking for words. Face-down tiles keep the exact size and spot they had face up (the newest tile keeps its `new` class while paused, so its pop-in doesn't replay on resume), and on wide screens the Paused banner floats over the top of the left column so nothing below it moves (Vaibhav noticed the tiles growing and jumping, 2026-11-29). Claim animations copy the destination tile's font size, so they match the smaller tiles in crowded games.

How a game ends: by itself once the bag is empty and no word can be made (`endCheck`, also run on resume, since an undo or accept while paused can leave nothing to make); by the end timer (Vaibhav, 2026-11-30): a hard cutoff `settings.endAfter` seconds (10/20/30, default 10) after the last tile is flipped (`g.endAt`, set in `doFlip`). Words made during the countdown don't add time (Vaibhav chose this over restarting it on each word). Pausing freezes it: the time left goes in `g.paused.left` and resume sets a new `g.endAt`. The server sends `endsIn` (ms), the page turns it into a local deadline and shows "The bag is empty. Game ends in 7s"; or by anyone pressing "Nobody can make a word? End it".

End of game (Vaibhav's request): the left column swaps the tiles and word bar for a results panel (`Results` in `public/app.js`). It's kept compact so the result, leaderboard and all three awards fit without scrolling at 1440×790 and up, even with 6 players (Vaibhav, 2026-11-30; checked again at 6, 2026-12-02): slim leaderboard rows, the hint on the result line, award labels beside their tiles, smaller award tiles (20×23), and once the game is over the results take only the height they need while the play by play fills the rest of the column (at least 120px; Vaibhav, 2026-12-02, replacing a 15% cap that left it squashed under a lot of empty space). Scrolling areas (play by play, player cards, results, popups) have thin rounded scroll bars in the board's colours (Vaibhav, 2026-12-02). On smaller screens a fade at the bottom (`.results.more`) shows there's more to scroll to. The `layout` browser test checks both.
- Leaderboard: every player with place, word count and points. Ties share a place.
- Biggest missed word (right under the leaderboard): the longest everyday word that could have been made at some point but never was. After every flip the server scans for words makeable from the middle, or the middle plus one table word (`noteChances`, about 50 ms at worst), and keeps the 30 longest, with the middle letters each would use (shown as "R A I from the middle plus OAR"). `game.made` lists claimed words (undo takes a word back out). It's only sent once the game is over, so it can't be used as a hint.
- Longest word on the final table, with whoever holds it. Every word tied for longest is shown.
- Biggest swing: the steal that moved the scores most, counted as the claimer's gain plus what others lost. Stealing DID (+1) to make DIOXIDE (+5) is a 6-point swing; extending your own word counts only the gain. Grabs from the middle never count.
  - `game.bigSwing` is worked out again after every claim, undo and accept (`bestSwing` in `lib/rules.js`) from the moves still standing in the play by play, plus `game.oldSwing`: the biggest swing among moves that dropped off the 40-entry play by play (those can't be undone any more).

## Screens and flow

Sign-in screen → Home screen → Settings (host only) → Lobby (big code tiles, copy invite, player list, settings summary; host starts the game, guests wait) → Game → back to lobby. ("Lobby" is a room's waiting room; the screen with Start a new game is the home screen.)

- Sign-in screen (Vaibhav, 2026-12-01), for signed-out visitors: a big "Sign in with Google" button ("Keep your stats and start public games."), then "or join a friend's game as a guest": name, game code, Join/Spectate. Links at the bottom: "Continue as guest" (remembered in that browser, `sg:guest`) and How to play. Skipped when sign in isn't set up (no `GOOGLE_CLIENT_ID`).
- Home screen, signed in or as a guest: left card "Hi, <username>" (guests: a name field and a small Sign in link), Start a new game, join with a code, How to play, and at the bottom "Signed in with Google · Sign out" (Vaibhav moved it there, 2026-12-01). Right card: Open games (public rooms), checked every 4 s. Each is titled by its game code in tiles (Vaibhav, 2026-12-01; not "<host>'s game"), with a Waiting/Full/Playing tag, players and settings, and both Join and Spectate (joining a game that's started or full watches it, as with a code). Under 860px they stack.
- First sign in: "Pick a username" (3 to 16 letters, numbers or underscores, starting with a letter; unique ignoring case). It's the only name other players see.
- Invite links (`/ABCD`): the sign-in screen with the code filled in when signed out, just that game's Join when signed in or a guest.

## Accounts, public rooms, moderation and telemetry (Vaibhav, 2026-12-01)

- Storage: `lib/store.js`, one SQLite file (`sahanagrams.db`, Node 24's built-in `node:sqlite`, so Node 24+ is required) next to `rooms.json` on the volume: `dim_users`, sessions (only hashes of tokens), the game data tables below, and `events` (app telemetry, 90 days). The first version's `users`/`games`/`results` tables are migrated away on startup (users keep their ids, so sessions stay valid).
- Sign in with Google: `/auth/google` → Google → `/auth/google/callback`, scope `openid` only. Only Google's account id (`sub`) is kept, never an email. Session cookie `sg_session` (HttpOnly, 6 months). Env: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (`GOOGLE_AUTH_URL`/`GOOGLE_TOKEN_URL` only for tests), optional `PUBLIC_URL`. Redirect URIs to register in Google Cloud: `https://sahanagrams.com/auth/google/callback` and `https://sahanagrams.vaibhavramamoorthy.com/auth/google/callback`.
- Guests can still play without signing in. Signed-in players play under their username (whatever name is sent), seats carry `userId`, and joining again from another device takes their own seat back. Nobody takes a signed-in player's seat by name, and a guest can't use anyone's username as a name.
- Game data tables (Vaibhav's design, 2026-12-01; no names anywhere except `dim_users.username`; `userid` is the signed-in account id, empty for guests and bots):
  - `dim_game_events`, kept 30 days: `event_ts`, `gameid`, `room_code`, `event_name`, `userid` (the actor), `is_bot`, `word`, `source` (`center_pool`/`steal`), `source_word` and `source_word_owner` (JSON arrays: the stolen words and their owners' userids), `word_owner` (undo/approve: the claimer/submitter). No event id and no extra-data column (Vaibhav). Events: game_start (userid = host), game_end (whoever pressed End; also written when a game is abandoned), word_played (bots too), word_rejected, word_undo and word_approve (userid = the actioner; an approve is followed by a word_played), and mid-game only: player_leave, player_kicked, player_rejoin, watcher_join. Written by `gameEvent`/`wordEvent` in server.js.
  - `dim_games`, kept: one row per game, inserted at `startGame` and completed at the end. Settings as columns, `lineup` (`humans` = 2+ people and no bots, `bots` = one person against bots, `mixed`), `end_reason` (no_words/timer/manual/abandoned: restart, back to lobby, or everyone gone), player counts, `winner_userid`/`is_tie`, `words_played` (net of undos), `longest_word`. No steal count (Vaibhav). The game id (`g` + base-36 time + random hex) is made in `startGame` and saved with the room.
  - `dim_game_players`, kept: one row per seat per finished game (abandoned games have none): place (ties share), score, words played (net of undos: the `undo` action adds the word's id to `g.undone`), longest word, `left_early`, and the seat's best steal (`best_steal_from` JSON array, `best_steal_word`, `best_steal_swing`). No steal counts (Vaibhav).
  - `dim_users`: account (userid, username, google_sub, created_at) plus stats by lineup (`_humans`, `_bots`, `_mixed`): games, games_completed (not left early; Vaibhav), wins (ties count), points, best_score, total_place, words; overall longest_word, first/last game, best steal (largest swing, only moves that took someone else's word, undone ones excluded; swing = gain + what others lost, `R.swing`); `elo_rating`/`elo_games` reserved. Rates and averages aren't stored. `rebuildUser` works a user's row out from `dim_game_players` and runs for each signed-in player whenever a game ends (`gameOver` → `store.gameFinished`, one transaction), so it can be rerun if a formula changes.
  - `me` returns these stats (overall and by lineup), but the UI doesn't show them yet: Vaibhav took them off the home card (2026-12-01) for a separate stats section later. ELO isn't built yet (later, including fixed bot ratings).
- Public rooms: a "Who can join" setting (Private/Public, private by default). Only signed-in people can make a game public (create or lobby settings). `publicRooms` lists public rooms whose host is connected and whose game isn't over, open lobbies first.
- Removing people (`kick`, host only): the × on players and watchers in the lobby, on player cards in a game, and in the watcher popover. They're kept out of that room by account (signed in) or name (guest), and their old token gets "The host removed you from this game." Mid-game it's like leaving: their words stay on the table.
- Names: `lib/names.js` `badName` turns down offensive guest names and usernames, undoing disguises (sh1t, f*ck, f u c k, fuuuck); short words that hide in normal names (ass, dick, cock) only count as whole words, so Cassandra and Hitchcock are fine.
- Room creation limit: 10 per IP per 10 minutes (`CREATE_LIMIT=max/seconds` to change).
- App telemetry (`track` in server.js, the `events` table, 90 days; never names): room_create, room_join (via code/link/public, watching), lobby leave and kick, signin, signup, client_error (from browsers, `reportError` in app.js), server_error. Game events live in `dim_game_events`. Nothing for the tutorial (Vaibhav). `GET /admin/report?key=ADMIN_KEY&days=30` sums it up: app and game event counts, games by day, how games ended, lineups, most-rejected/approved/undone words, errors. Off unless `ADMIN_KEY` is set.
- Test knobs: `BOT_FLIP_MS` (a bot's wait before flipping, default 2200) and `CLOCK_MS` (the server clock's tick, default 500) let tests finish games with bots quickly.
- Privacy and terms (2026-12-01, for Google's consent screen): `public/privacy.html` and `public/terms.html`, served at `/privacy` and `/terms`, linked in small type at the very bottom of every page except the game screen, outside the cards (`.site-foot`; Vaibhav, 2026-12-01). They describe exactly what's stored (above); keep them in step when that changes, and update the date. Deletion requests go to the support email on Google's consent screen. They don't name Vaibhav (his request, 2026-12-01).
- Local: `npm run dev:signin` runs the app on localhost:3000 with a stand-in Google page (type any account name; each is a different person), state in `state-dev/`, admin key `dev`.

## Game screen layout (Vaibhav's choice, 2026-11-28; replaces the prototype's single column)

It fits a laptop window (checked at 1440×790 and 1280×720) with no page scrolling.

Two columns, left 1/3 and right 2/3 (Vaibhav wanted the player panes to get most of the room):
- **Left:**
  1. Face-down tiles as a loose, randomly rotated cluster at the top.
  2. Revealed tiles scattered loosely in the open area below. Each new tile picks a spot away from the others and keeps it until claimed (`spots` in `Game`, stored as % of the area).
  3. The turn pill ("Your turn: press Enter to flip") and the word bar, bottom left. Pressing Enter with an empty box on your turn flips a tile; there is no separate flip button.
  4. The play-by-play under the word bar, in a short box that scrolls. It moved here from the right column so the players get the full height.
- **Right:**
  - Every player's words, including yours with "(you)", in one vertical column of cards. The cards take the column's full height and scroll by themselves. Word tiles are kept small (27×30) so late-game tables fit. If they still don't fit (6 players, short screens), `fitWords` in app.js steps the cards and tiles down to `dense` (23×26) then `denser` (19×22), whichever is the biggest that fits; past that the column scrolls. For 6 players (2026-12-02) `denser` also slims the cards (less padding, smaller name and score, 3px gaps), and a 6-row leaderboard has slimmer rows. Checked with a full 5-player game, and again with 6: normal size fits at 1280×720 and up, dense at 1366×650, denser at 1280×560.

Under 860px wide it falls back to one column that scrolls, with the play-by-play last.

Look: Bananagrams-like cream tiles (#FBF5E6, black Fredoka 700 letters, thick bottom edge), banana background (#FFF4CC), ink #2A2010, accent #F5C518, Nunito body text. Keep on-screen text minimal; Vaibhav removed status lines and filler copy.

## Word data

- `data/words.json`: `{"fam":[...]}`. Each entry is a space-separated group of lowercase words.
  - A plain entry or an entry starting with `*` is an inflection family, and its words are valid words. `*` marks common/everyday words.
  - An entry starting with `~` is a derivation group, or a group of spelling variants (HONOR/HONOUR), used only to block related-form steals. It doesn't add valid words.
  - Two words are "related" if they share an inflection family (blocked when "plurals/tenses" is on) or a `~` group (blocked when "related forms" is on).
- In memory (`buildDict` in `lib/rules.js`) the list is kept compact because it's most of the server's memory: words sorted A→Z and found by binary search, letter counts and letter bitmasks in typed arrays, and each word's families as a slice of one `Int32Array`. Searches go longest first and skip words too long to make, so the per-flip missed-word search takes a few ms. Moving to this (2026-11-29) took the list from about 55 MB to about 7 MB of JS heap.
- `scripts/build_words.py` regenerates the file. Usage: `python3 scripts/build_words.py <scowl-pre.txt> <english-wordnet/src/yaml> <out.json>`.
  - Word list: English Speller Database (formerly SCOWL), https://github.com/en-wl/wordlist (`data/scowl-pre.txt`), sizes ≤70 plus ENABLE.
    - Everyday = SCOWL size ≤50. Vaibhav looked at samples: size 60 adds about 10k families, half of them obscure. CUBBY is size 70, so no cutoff fixes it.
    - The parser follows SCOWL's documented format.
      - It reads spelling tags (`A`/`B`/`_v`…), definition notes `{…}`, usage notes `(…)` and `(a | ~: b)` alternatives.
      - Roman numerals (XXIII, LXIV; SCOWL has them as everyday words) are dropped, except MIX and MMM (Vaibhav, 2026-11-29).
      - NTH, PSST, PWN and PWNS are dropped by hand (`BLOCKED` in the script; Vaibhav, 2026-11-30).
      - DADO (and DADOS, DADOES) is full-list only by hand (`NOT_EVERYDAY` in the script; Vaibhav, 2026-11-30), so bots don't play it.
      - British-only spellings, rare variants, uncommon or "inapplicable" plurals (ABANDONMENTS) and vulgar words go in the full list only. Offensive words and archaic or misspelt forms are dropped.
      - Before 2026-11-28 it skipped all of these, which lost COLOR, OKAY and DIE and invented about 10k junk words like CHILDS and AUTHORITYS.
    - `npm test` has a regression test for this.
  - Derivations: Open English WordNet, https://github.com/globalwordnet/english-wordnet (`src/yaml`, `derivation` + `pertainym`).
- Vaibhav wants Merriam-Webster eventually. Options:
  - MW Collegiate Dictionary API: free for non-commercial use, 1000 queries/day per key, needs a server-side proxy for the key.
  - NASPA Word List (built on MW's Official Scrabble Players Dictionary): free licence under US$1,000/yr revenue, NASPA membership required.

## The real app

- `server.js`: a dependency-free Node server, set up the same way as Vaibhav's live-trivia app.
  - It uses `node:http`, Server-Sent Events at `/events?code&token`, and actions at `POST /api/<action>`.
  - It keeps one in-memory room per 4-letter code, saved to `STATE_DIR`/`RAILWAY_VOLUME_MOUNT_PATH` as `rooms.json`. Saves happen at most every 2 s, plus once on shutdown (SIGTERM), so a redeploy loses nothing. Someone connecting or dropping off isn't saved. Rooms untouched for 12 h are dropped unless someone in that room is still connected.
  - The bag is saved as a string of letters plus a seed. `bagLayout(seed, total)` recreates where the face-down tiles sit, so positions are never saved (a saved game is about 1 KB). `upgradeGame` converts older saves.
  - Live updates: each change builds one snapshot per room and sends it to everyone (only `me` differs). The face-down layout is sent once per game as an SSE `layout` event. Undo/accept-only fields (`took`, `prevFlipper`, `rem`, `flips`) stay on the server.
  - Static files are kept in memory, gzipped, with ETags, so a repeat visit gets 304s. Fonts (`public/fonts`, Fredoka + Nunito under the SIL OFL) are served by the app, not Google, and cached for a year.
- `lib/rules.js`: the prototype's `claim`/`commit`/`scan`/`related`/`withEndCheck`, ported as pure functions (`resolveClaim`, `commit`, `scan`, `related`, `endCheck`).
- `public/app.js`: the UI, using vendored Preact + htm with no build step. `public/styles.css` keeps the prototype's look.
- `test/`: see Testing below.
- Prototype pieces that changed:
  - Bots are a testing tool. The host adds or removes them in the lobby, and they count toward the two-player minimum. They run on the server's clock: they flip on their turn after 2.2 s and call everyday words or steals. Each bot has a strength (Easy/Normal/Hard, Normal to start), set with a toggle on its chip in the lobby. Vaibhav moved this out of the create-game settings.
  - Bot levels (Vaibhav's design, 2026-11-30; all numbers in `BOT_PROFILES` in `lib/rules.js`). Bots only play everyday words, from the middle or stealing one table word.
    - Limits: Easy makes words of 7 letters at most, adds 1 letter per steal, and swaps letters only when stealing a word of 4 letters or fewer. Normal: 9 letters, 2 added, any swaps stealing words up to 5 letters, at most 1 swap beyond. Hard: any length, 3 added, any swaps.
    - Each word has a shape (`moveShape`): letters beyond 3, swaps (letters of the stolen word that must move: stolen length minus the longest run that stays in order; COVER → COVERT 0, AUTO → ABOUT 1, FEATURING → CENTRIFUGAL 4), and letters a steal adds beyond the first.
    - Notice: each bot rolls once per possible word (a word plus what it steals), the first time it becomes possible. Of the words that become possible at once (after a flip, say), it considers only `consider` of them, picked at random (Easy 4, Normal 7, Hard 10; Vaibhav raised them from 1/2/3 after finding Normal too easy), and rolls for those; the rest go unnoticed. Vaibhav added this because with many words on the board, a bot only needs to notice one. Chance = base × letter^len × swap^swaps × added^extra (2 to 99%). Missed means never; if the word stops being possible and comes back, that's a new roll.
    - Delay: base + letter×len + swap×swaps + added×extra, ±20%, counted from when it became possible, in unpaused game time (`g.pausedMs`). The bot calls the longest noticed word whose delay has passed; if several bots are ready at once, a random one wins.
    - Rest (Vaibhav, 2026-11-30, because Normal felt too quick): after calling a word, a bot can't call another for its level's `rest` (Easy 4 s, Normal 3 s, Hard 1.5 s; `botRest`). It keeps noticing words meanwhile, and their delays keep running. Only the winner of a race rests.
    - Examples (chance, average delay), Easy / Normal / Hard: CAT from the middle 12% 4.0 s / 15% 2.1 s / 25% 1.2 s; COVER → COVERT 5% 6.4 s / 8% 3.3 s / 20% 2.1 s; RAIN → RACING no / 6% 3.8 s / 19% 2.4 s; AUTO → ABOUT 3% 7.1 s / 7% 3.6 s / 19% 2.1 s; FEATURING → CENTRIFUGAL no / no / 8% 5.1 s. Vaibhav lowered all the chances substantially on 2026-11-30 (3-letter bases went 60/80/98% → 45/62/85% → 12/15/25%; the per-letter, swap and added factors are unchanged).
    - Server: `botTurn` works out the possible words once per board (`R.botMoves`, cached on the board; a random 3,000 at most, since a crowded middle can allow 30,000) and runs `R.botStep` for each bot every 500 ms. `botStep` only does its full pass (new rolls, forgetting) when the board changed; otherwise it just checks the few words it noticed. Finding words takes 10 to 40 ms per board. What each bot noticed is in memory only.
    - Simulated (10 games each, after lowering the chances and adding `consider`, 2026-11-30): words per bot per game in same-level games, Easy about 4, Normal about 18, Hard about 34 (all three were about 40 before). Easy vs Normal vs Hard: about 4 / 9 / 47 words. With `consider` raised to 4/7/10: same-level games about 21 / 31 / 37 words; one of each about 2 / 11 / 59. Vaibhav, playing the 4/7/10 settings (2026-11-30): Normal is about his skill level (he won 32 to two Normals' 27 and 17). Use that as the anchor when retuning: Easy should be clearly beatable, Hard clearly harder.
    - `npm run botsim [games] [levels]` (`scripts/botsim.js`) plays bot-only games in fast-forward with the same functions and prints score, words, steal rate, word length and reaction time by level, for tuning. First run, 2026-11-30: in 3-way games Hard takes nearly everything (about 89 points vs 4 for Normal and 0 for Easy), because its 1 to 2 s reactions win almost every race; two Easy bots alone make about 37 words a game, two Hard bots about 42.
  - Invites are real links (`/ABCD`).
  - Link previews (iMessage, Messenger…): Open Graph tags in `public/index.html` point at `public/og.jpg` (1200×630, JPEG to keep it small). `serveInvite` in `server.js` changes the preview title for `/ABCD` links to "Join my Sahanagrams game · ABCD". The image and `apple-touch-icon.png` are drawn in `scripts/og/og.html` and rendered by `scripts/og/render.mjs` (puppeteer-core + Chrome).
  - The host's "Back to lobby" moves everyone. Guests get "Leave" instead, and their words stay on the table.
  - Watching (Vaibhav, 2026-11-29): anyone can join to watch (Spectate, the smaller button under Join on the home screen; the code box is as tall as Join beside it; Join is the main action and what Enter does), and anyone who joins once the game has started (or when it's full) watches. Watchers are `room.watchers` ({id, token, name, next}), not players: they see the whole game but every game move (`player()` in server.js) refuses them. In the lobby, "Play instead" / "Just watch instead" switch right away (same id and token). During a game a watcher can tap "Play next game" (`next`), which seats them on restart or back to lobby. Players can't switch to watching mid-game. A same-name rejoin still takes back a player's seat. Who's watching is an eye-and-count chip in the game header (tap for names, in a floating popover), so it takes no room from the board. A watcher's own "You're watching / Play next game" bar sits where the word bar would be.
  - Restart (Vaibhav, 2026-11-29): the host's restart icon (with a confirm mid-game) and "Play again" (in the dark Game over box on the end screen) start a fresh game straight away with the same settings and players, plus watchers who asked to play. Players who left are dropped.
  - Joining with an offline player's name takes that seat back.
  - An offline flipper is skipped after 8 s.
  - At most 6 players (Vaibhav, 2026-12-02; was 5, and 8 before 2026-11-29). `MAX_PLAYERS` in server.js and `MAX_SEATS` in app.js. Anyone joining a full room watches.
- Hosting: GitHub `vaibhavram/sahanagrams` → Railway (deploys from `main`, with a volume for state) → `https://sahanagrams.com` (since 2026-12-01).
  - The domain is registered at Wix, but its DNS is on Cloudflare (nameservers `ajay`/`eloise.ns.cloudflare.com`), because Wix can't put a CNAME on the bare domain, which Railway needs. Cloudflare records: CNAME `@` → Railway's target (DNS only, grey cloud: Railway issues the certificate), TXT `_railway-verify`, and `www` → `sahanagrams.com` proxied, with a Cloudflare redirect rule www → root.
  - The Railway plan allows two custom domains per service: `sahanagrams.com` and the old `sahanagrams.vaibhavramamoorthy.com` (still a CNAME on Wix DNS). The server 301-redirects pages at the old address to `SITE` (`OLD_HOSTS` in server.js), except `/api/`, `/events` and `/healthz`, so games already open there keep going. Sign-ins don't carry over between the two domains.
  - Link previews (`og:url`, `og:image`, invite titles) use sahanagrams.com.
- Local tools on Vaibhav's Mac (macOS 12):
  - Node comes from nvm.
  - `gh` is at `~/.local/bin/gh`, because Homebrew can't build it here.
  - `railway` is installed through npm globally.

## Testing (Vaibhav, 2026-11-30: run all of it for every addition)

Every change gets tests for what it adds or fixes, and nothing ships unless `npm run check` passes.
- `npm test` (about 25 s): `test/telemetry.test.js` (the game data tables, from real games: events, lineups, abandoned games, ties, best steals, stats, the migration and the 30-day clean-up), `test/accounts.test.js` (sign in through a stand-in Google, usernames, name checks, public rooms, removing people, stats, the report, the creation limit), `test/rules.test.js` (game rules, word list), `test/deploy.test.js` (`/status`, the version, the restarting notice, downtime as a pause, through a real restart), `test/log.test.js` (play by play wording), `test/bots.test.js` (bot limits, chances and delays against the agreed table, fixed-dice behaviour, simulated games) and `test/server.test.js` (a real server over HTTP: joining, watching, restart, reject/accept, the end timer).
- `npm run test:e2e` (about 1.5 min; three files at a time): `test/e2e/*.e2e.js` drive the real UI in headless Chrome, with several players in separate browser profiles. They cover:
  - creating and joining, flipping with Enter and claiming by typing (`play`)
  - pause keeping tiles still, then accept and undo (`pause`)
  - watchers, mid-game joins, Play next game and restart (`watch`)
  - a full 6-player game where every word must fit on screen at 5 window sizes, the end screen must fit at 1440×790 and up (or show its fade), and the phone layout mustn't scroll sideways (`layout`)
  - each bot's level shown next to its name in the player cards (`bots`)
  - word history: a watcher during play, a player while paused and after the game (`history`)
  - emoji reactions: the + on hover, the picker, the burst for others, reactions on the play by play and in the word history (adding and taking back), and press-and-hold on a phone (`react`)
  - how to play: the home link and the in-game "?", stepping through the cards, keys kept out of the game (`howto`)
  - a deploy mid-game: the updating banner, the game carrying on, and the reload waiting for the game to end (`update`; `env.stopServer()`/`env.startServer()` restart on the same port and state)
  - the sign-in screen, picking a username, a public game found and joined by a guest, removing them, signing out (`accounts`)
  Every browser test also fails on any page error.
- `npm run check` runs both. GitHub runs it on every push (`.github/workflows/test.yml`).
- `npm run deploy` (`scripts/deploy.sh`) is the way to ship. It refuses if anything is uncommitted, lists the commits it's shipping, runs `npm run check`, waits for a quiet moment (below), then pushes, redeploys on Railway, waits for SUCCESS and checks `/healthz`.

## Deploying without interrupting games (Vaibhav, 2026-12-02)

- Batch changes: commit as each one lands, deploy only when Vaibhav says (not after every change).
- Deploy when nobody's playing: `scripts/deploy.sh` polls `GET /status` (`{ version, games, players, lobbies }`, counts only: a game counts while it's being played or paused and someone in it is connected) every 15 s until no game is in progress, for up to `DEPLOY_WAIT` minutes (default 20), then deploys anyway. `npm run deploy -- --now` skips the wait. The wait happens before the Railway build, and the build takes a minute or two, so a game can still start in between; the rest covers that.
- Railway stops the old server before starting the new one (the volume can't be shared), so a deploy is a gap of a few seconds to about half a minute. On SIGTERM the server sends every open page an SSE `restarting` event, saves the rooms (each with `savedAt`), and exits. Pages show a yellow "Sahanagrams is updating. Your game picks up again in a few seconds." banner at the top until the stream is back (plain "Reconnecting…" otherwise). On startup the downtime counts like a pause: `g.endAt`, `g.lastAction` (auto-flip) and `g.pausedMs` (bots) move forward by it.
- New page code: `APP_VERSION` is a fingerprint of everything in `public/` (or the `APP_VERSION` env var, for tests). It's sent as the SSE `hello` event and an `X-App-Version` header on every API answer. When a page sees a different version from the one it started with, it reloads at the next safe moment: home screen, a lobby or a finished game, not in settings or the how-to, and not while something's typed in a box (it looks again every 5 s). Never mid-game.
- `api()` turns a failed fetch into "Can't reach Sahanagrams right now. Try again in a moment." instead of the browser's error.
- Helpers: `test/helpers.js` (start a server with extra env, call the API with a session cookie, read a player's live state, flip everything, `fakeGoogle`/`signIn`, `stayConnected`) and `test/e2e/browser.js` (Chrome, players, `findMove` and `findNonWord` from the real word list, tile positions). puppeteer-core is the only dev dependency, and it uses the Chrome already installed (`CHROME_PATH` to override).
- Pruned for speed (Vaibhav, 2026-12-02, "testing is taking a lot longer"): the browser end-timer test (the server test covers the clock and pausing) and the simulated bot-strength games (use `npm run botsim` when tuning) were removed; browser tests run 3 at a time; the server tests' server uses fast bots and clock (`BOT_FLIP_MS=300`, `CLOCK_MS=100`); how-to-play waits only where it asserts something. Keep new tests quick: prefer API-level tests over browser ones, and the test knobs over real waits.
- Tests that wait on the server's clock (the end timer, bots) take 10 s or more each; that's expected.

## Prototype-only pieces (replaced in the real app)

- Bots stand in for other players. They flip on their turns, claim common words and steal. Their speed is a tweak.
- Friends "joining" the lobby and the guest auto-start are simulated.
- "Copy invite" copies text with the code, because there's no real URL yet.

## Next steps

Playtest with friends and add the host settings that come out of it. Look at a Merriam-Webster word source (see above).
