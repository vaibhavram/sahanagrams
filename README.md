# Sahanagrams

A Bananagrams variant for friends. Players take turns flipping tiles into the middle. Anyone can call a word made from those tiles at any time, or steal a whole word off the table by adding at least one tile from the middle. The game ends when the bag is empty and nobody can make a word.

Live at **sahanagrams.vaibhavramamoorthy.com**. Start a game, then send friends the 4-letter code or the invite link (`/ABCD`).

## How it works

- **One Node process with no dependencies** (`server.js`). It uses plain `node:http` and Server-Sent Events for live state. Every action is a JSON `POST /api/<action>`.
- **The server is the only judge.** Each game code is a room held in memory, and every flip and claim is checked and applied there, one at a time. Two people calling the same word at once can't both get the tiles.
- **Rules** live in `lib/rules.js`, ported from the design prototype (`prototype/game-prototype.dc.html`).
- **Words** come from `data/words.json`, loaded once at startup. See `CLAUDE.md` for the format and how to rebuild it.
- **Seats:**
  - Joining gives you a private token, stored in your browser, so a refresh or a dropped connection puts you back in your seat.
  - If you switch devices, join again with the same name and you get your seat back.
- **Absent players:** a flipper who disconnects loses the turn after 8 seconds, so the game doesn't stall.
- **Persistence:** rooms are saved to `rooms.json` in `STATE_DIR` (the Railway volume), so games survive a redeploy. Rooms nobody has touched for 12 hours are dropped.
- **Front end:** `public/` holds Preact + htm (vendored, no build step) and one stylesheet.

## Local development

```bash
npm run dev    # http://localhost:3000, restarts on change
npm test       # rules tests + a two-player game played through the real server
```

Open two browser profiles (or one normal and one private window) to play against yourself.

## Deploy

Railway deploys from this repo's `main` branch and runs `npm start`. A volume is mounted for `rooms.json`; the server finds it through `RAILWAY_VOLUME_MOUNT_PATH`, or you can set `STATE_DIR`.
