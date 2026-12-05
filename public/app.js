import { html, render, useState, useEffect, useLayoutEffect, useRef } from './vendor/preact-htm.js';
import { logText } from './log.js';

// ───────────────────────── helpers
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
const tokKey = (code) => 'sg:tok:' + code;
const FULL = { A:13,B:3,C:3,D:6,E:18,F:3,G:4,H:3,I:12,J:2,K:2,L:5,M:3,N:8,O:11,P:3,Q:2,R:9,S:6,T:9,U:6,V:3,W:3,X:2,Y:3,Z:2 };
const bagSize = (bag) => Object.values(FULL).reduce((a, n) => a + (bag === 'half' ? Math.max(1, Math.round(n / 2)) : n), 0);
const DEFAULTS = { bag: 'full', autoFlip: 10 }; // the only host settings; the rest of the rules are fixed (lib/rules.js FIXED_RULES)
const MAX_SEATS = 6; // matches MAX_PLAYERS on the server
const ROT = [-4, 3, -2, 4, -3, 2, -4, 3, -2, 4, -3];
const score = (p) => p.words.reduce((a, w) => a + w.text.length - 2, 0);
const codeFromPath = () => { const m = location.pathname.match(/^\/([A-Za-z]{4})\/?$/); return m ? m[1].toUpperCase() : ''; };
const pastFromPath = () => { const m = location.pathname.match(/^\/game\/(g[a-z0-9]{6,24})\/?$/); return m ? m[1] : ''; }; // a past game: /game/<gameid>

async function api(action, body) {
  let r;
  try { r = await fetch('/api/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { const e = new Error('Can’t reach Sahanagrams right now. Try again in a moment.'); e.status = 0; throw e; }
  noteVersion(r.headers.get('X-App-Version'));
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || 'Something went wrong.'); e.status = r.status; throw e; }
  return d;
}

// The page code's version, from the server. When a deploy changes it, this page is out of date
// and reloads at the next safe moment (not mid-game; see App).
let seenVersion = null, stale = false;
const staleSubs = new Set();
function noteVersion(v) {
  if (!v) return;
  if (!seenVersion) seenVersion = v;
  else if (v !== seenVersion && !stale) { stale = true; staleSubs.forEach((f) => f()); }
}
function useStale() {
  const [s, set] = useState(stale);
  useEffect(() => { const f = () => set(true); staleSubs.add(f); return () => staleSubs.delete(f); }, []);
  return s;
}

// Errors in the page go to the server's telemetry (a few per page load at most). Turned-down
// moves ("Not your turn") aren't errors.
let errorsSent = 0;
function reportError(msg, src, line) { if (errorsSent++ < 5) api('clientError', { msg: String(msg || ''), src, line }).catch(() => {}); }
addEventListener('error', (e) => reportError(e.message, e.filename, e.lineno));
addEventListener('unhandledrejection', (e) => { if (!(e.reason && e.reason.status)) reportError(e.reason && e.reason.message || e.reason); });

// Live room state over Server-Sent Events. onGone fires if the server no longer knows this seat.
function useRoom(code, token, onGone) {
  const [room, setRoom] = useState(null);
  const [online, setOnline] = useState(true);
  const [updating, setUpdating] = useState(false); // the server said it's restarting for an update
  useEffect(() => {
    if (!code || !token) { setRoom(null); return; }
    let es, retry, dead = false, offTimer = null;
    // "Reconnecting…" only once the stream has been down a few seconds (perf audit, 2026-12-04): the server
    // ends each stream every 10–14 minutes and phones and networks blip, and the page is back in about a second
    const up = () => { clearTimeout(offTimer); offTimer = null; setOnline(true); };
    const down = () => { if (!offTimer) offTimer = setTimeout(() => { if (!dead) setOnline(false); }, 3500); };
    const open = () => {
      es = new EventSource(`/events?code=${code}&token=${token}`);
      es.onopen = up;
      // the face-down tile layout comes once per game, before the first state that needs it
      let layout = null;
      es.addEventListener('layout', (e) => { layout = JSON.parse(e.data); });
      es.addEventListener('hello', (e) => { up(); noteVersion(JSON.parse(e.data).v); });
      es.addEventListener('restarting', () => setUpdating(true));
      es.onmessage = (e) => {
        const r = JSON.parse(e.data);
        if (r.game) r.game.layout = layout && layout.seed === r.game.seed ? layout.spots : [];
        if (r.game) r.game.endsAt = r.game.endsIn == null ? null : Date.now() + r.game.endsIn; // local clock
        setRoom(r); up(); setUpdating(false);
      };
      es.onerror = () => {
        down();
        if (es.readyState !== EventSource.CLOSED) return; // the browser is retrying by itself
        // the server refused the stream: find out whether the seat is gone or it was just a blip
        api('check', { code, token }).then(() => { if (!dead) retry = setTimeout(open, 1500); }, (err) => {
          if (dead) return;
          if (err.status === 403 || err.status === 404) onGone(err.message);
          else retry = setTimeout(open, 2500);
        });
      };
    };
    open();
    return () => { dead = true; clearTimeout(retry); clearTimeout(offTimer); es && es.close(); };
  }, [code, token]);
  return [room, online, updating];
}

// ───────────────────────── app
function App() {
  const [name, setName] = useState(ls.get('sg:name') || '');
  const [code, setCode] = useState(() => { const c = codeFromPath(); return c && ls.get(tokKey(c)) ? c : ''; });
  const token = code ? ls.get(tokKey(code)) : null;
  const [joinCode, setJoinCode] = useState(codeFromPath());
  const [homeErr, setHomeErr] = useState('');
  const [creating, setCreating] = useState(false); // settings screen before a game exists
  const [editing, setEditing] = useState(false);   // settings screen from the lobby
  const [draft, setDraft] = useState(DEFAULTS);
  const [howTo, setHowTo] = useState(false);
  // who's signed in: { google (sign in is set up), user: { username, stats } | null, pending (needs a username) }
  const [account, setAccount] = useState(null);
  const [guest, setGuestState] = useState(ls.get('sg:guest') === '1'); // chose "Continue as guest"
  const setGuest = (on) => { setGuestState(on); ls.set('sg:guest', on ? '1' : null); };
  const loadAccount = () => { api('me', {}).then(setAccount, () => setAccount({ google: false, user: null, pending: false })); };

  // a past game (Vaibhav, 2026-12-03): /game/<gameid>, opened from the stats card's recent games; anyone with
  // the link. Its end screen for 30 days (read-only), then the standings that are kept for good.
  const [past, setPast] = useState(pastFromPath);
  const [pastData, setPastData] = useState(null); // { archived } | { summary } | { error }
  useEffect(() => {
    setPastData(null);
    if (!past) return;
    let dead = false;
    api('pastGame', { gameid: past }).then((d) => {
      if (d.archived) { // shown like the end screen it was: nobody greyed out as offline, no clocks
        d.archived.game.layout = []; d.archived.game.endsAt = null;
        for (const p of d.archived.players) p.online = true;
      }
      if (!dead) setPastData(d);
    }, (e) => { if (!dead) setPastData({ error: e.message }); });
    return () => { dead = true; };
  }, [past]);
  const openPast = (id) => { history.pushState(null, '', '/game/' + id); setPast(id); scrollTo(0, 0); };
  const closePast = () => { history.pushState(null, '', '/'); setPast(''); };

  const goHome = (err = '') => {
    if (code) ls.set(tokKey(code), null);
    setCode(''); setEditing(false); setCreating(false); setHomeErr(err);
    history.replaceState(null, '', '/');
  };
  const [room, online, updating] = useRoom(code, token, (msg) => { setJoinCode(code); goHome(msg); });

  useEffect(() => {
    const onPop = () => { const c = codeFromPath(); setJoinCode(c); setCode(c && ls.get(tokKey(c)) ? c : ''); setPast(pastFromPath()); };
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);

  const enter = (c, tok) => {
    ls.set(tokKey(c), tok);
    history.pushState(null, '', '/' + c);
    setCode(c); setCreating(false); setEditing(false); setHomeErr('');
  };
  useEffect(() => { if (!code) loadAccount(); }, [code]); // and again back home, for fresh stats
  useEffect(() => {
    if (!/[?&]signin=failed/.test(location.search)) return;
    setHomeErr('Signing in didn’t work. Try again.');
    history.replaceState(null, '', location.pathname);
  }, []);
  const user = account && account.user;
  const signIn = () => { location.href = '/auth/google?next=' + encodeURIComponent(location.pathname); };
  const signOut = async () => { try { await fetch('/api/logout', { method: 'POST' }); } catch {} setGuest(false); loadAccount(); };
  const myName = user ? user.username : name.trim();
  const saveName = (v) => { setName(v); ls.set('sg:name', v.trim()); setHomeErr(''); };

  const startCreate = () => {
    if (!myName) return setHomeErr('Pop your name in first.');
    setDraft({ ...DEFAULTS, public: false }); setCreating(true); setHomeErr('');
  };
  const confirmCreate = async () => {
    try { const d = await api('create', { name: myName, settings: draft }); enter(d.code, d.token); }
    catch (e) { setCreating(false); setHomeErr(e.message); }
  };
  // fromList: a code picked from the open games list
  const join = async (e, watch = false, fromList = '') => {
    if (e) e.preventDefault();
    const c = (fromList || joinCode).toUpperCase().replace(/[^A-Z]/g, '');
    if (!myName) return setHomeErr('Pop your name in first.');
    if (c.length !== 4) return setHomeErr('Game codes are 4 letters.');
    const via = fromList ? 'public' : codeFromPath() === c ? 'link' : 'code';
    try { const d = await api('join', { name: myName, code: c, watch, via }); enter(d.code, d.token); }
    catch (err) { setHomeErr(err.message); }
  };

  // an invite link (/ABCD) when signed in: straight into that game (its lobby, or watching if it's started or
  // full), no join screen (Vaibhav, 2026-12-03). Signed out, it's the join screen as before.
  const linkJoined = useRef(false);
  useEffect(() => {
    if (linkJoined.current || code || !user) return;
    const c = codeFromPath();
    if (!c || joinCode !== c) return;
    linkJoined.current = true;
    join(null, false, c);
  }, [user, code]);

  const act = (action, extra = {}) => api(action, { code, token, ...extra });
  const leave = async () => { try { await act('leave'); } catch {} goHome(); };

  let body;
  const inRoom = code && room && room.code === code;
  const pastView = !code && past && pastData && pastData.archived; // a past game's end screen
  if (past && !code) {
    body = !pastData ? html`<p class="waiting" style="text-align:center">Loading…</p>`
      : pastData.archived ? html`<${Game} room=${pastData.archived} act=${() => Promise.reject(new Error('This game is over.'))} watching=${true} isHost=${false} readOnly />`
      : pastData.summary ? html`<${PastSummary} s=${pastData.summary} onHome=${closePast} />`
      : html`<section class="card narrow"><h2>Game not found</h2><p>${pastData.error}</p><button type="button" class="btn primary" onClick=${closePast}>Back home</button></section>`;
  } else if (creating) {
    body = html`<${Settings} s=${draft} set=${setDraft} label="Create game" signedIn=${!!user} onBack=${() => setCreating(false)} onSave=${confirmCreate} />`;
  } else if (!code) {
    body = html`<${Home} name=${name} setName=${saveName} joinCode=${joinCode} setJoinCode=${(v) => { setJoinCode(v.toUpperCase()); setHomeErr(''); }}
      err=${homeErr} onCreate=${startCreate} onJoin=${join} onWatch=${() => join(null, true)} onHowTo=${() => setHowTo(true)}
      account=${account} guest=${guest} onGuest=${() => { setGuest(true); setHomeErr(''); }} onSignIn=${signIn} onSignOut=${signOut} onAccount=${loadAccount} onPick=${(c, watch) => join(null, watch, c)}
      onOpenGame=${openPast} />`;
  } else if (!inRoom) {
    body = html`<p class="waiting" style="text-align:center">Loading…</p>`;
  } else if (editing && room.phase === 'lobby') {
    body = html`<${Settings} s=${draft} set=${setDraft} label="Save settings" signedIn=${!!user} onBack=${() => setEditing(false)}
      onSave=${async () => { try { await act('settings', { settings: draft }); } catch {} setEditing(false); }} />`;
  } else if (room.phase === 'lobby') {
    body = html`<${Lobby} room=${room} onLeave=${leave} onEdit=${() => { setDraft({ ...room.settings, public: room.public }); setEditing(true); }} act=${act} />`;
  } else {
    body = html`<${Game} room=${room} act=${act} watching=${room.watchers.some((w) => w.id === room.me)} isHost=${room.hostId === room.me} />`;
  }

  const [sound, setSound] = useState(soundOn);
  const toggleSound = () => { const on = !sound; setSoundOn(on); setSound(on); if (on) unlockAudio(); };
  const isHost = inRoom && room.hostId === room.me;
  const inGame = inRoom && room.phase === 'game' && !creating;
  const watching = inRoom && room.watchers.some((w) => w.id === room.me);
  // a deploy changed the page code: reload when it can't interrupt anything (home, a lobby, a finished
  // game; not mid-game, not in settings, not while something's being typed)
  const isStale = useStale();
  const [, recheck] = useState(0);
  useEffect(() => {
    if (!isStale || creating || editing || howTo) return;
    if (code && !(inRoom && (room.phase === 'lobby' || (room.game && room.game.over)))) return;
    const typing = document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName) && document.activeElement.value;
    if (typing) { const t = setTimeout(() => recheck((n) => n + 1), 5000); return () => clearTimeout(t); } // look again soon
    location.reload();
  });
  const restart =() => { if (room.game.over || confirm('Start a new game for everyone? This one ends now.')) act('restart').catch((e) => alert(e.message)); };
  const backToLobby = () => { if (room.game.over || confirm('End this game for everyone and go back to the lobby?')) act('lobby').catch(() => {}); };
  const leaveGame = () => { if (watching || room.game.over || confirm('Leave this game? Your words stay on the table.')) leave(); };
  // the logo goes home from anywhere (Vaibhav, 2026-12-03): out of a past game, settings or an invite link
  // straight away; out of a lobby or a game the way Leave does (asking first if others are there or it's mid-game)
  const logoHome = () => {
    setHowTo(false);
    if (past && !code) return closePast();
    if (!code) {
      setCreating(false);
      if (codeFromPath()) { setJoinCode(''); history.replaceState(null, '', '/'); }
      return;
    }
    if (!inRoom) return goHome();
    setEditing(false);
    if (room.phase === 'lobby') {
      if (room.players.filter((p) => !p.bot && p.id !== room.me).length && !confirm('Leave this game and go home?')) return;
      return leave();
    }
    leaveGame();
  };

  return html`<div class=${"page" + (inGame || pastView ? " in-game" : "") + (!code && !creating && !past ? " at-home" : "")}><div class="wrap">
    <header>
      <h1 class="logo" aria-label="Sahanagrams" title="Home" role="link" tabindex="0" onClick=${logoHome} onKeyDown=${(e) => { if (e.key === 'Enter') logoHome(); }}>
        ${'SAHANAGRAMS'.split('').map((c, i) => html`<span aria-hidden="true" style=${`transform:rotate(${ROT[i]}deg)`}>${c}</span>`)}
      </h1>
      ${pastView && html`<div class="head-right">
        <span class="past-when">Game from ${whenText(pastData.archived.endedAt)}</span>
        <button type="button" class="btn sm" onClick=${closePast}>Back home</button>
      </div>`}
      ${inGame && html`<div class="head-right">
        <button type="button" class="btn sm icon help" aria-label="How to play" title="How to play" onClick=${() => setHowTo(true)}>?</button>
        ${room.watchers.length > 0 && html`<${WatchCount} room=${room} act=${act} isHost=${isHost} />`}
        <button type="button" class=${'btn sm icon' + (sound ? '' : ' muted')} aria-pressed=${sound ? 'true' : 'false'}
          aria-label=${sound ? 'Sound on (turn off)' : 'Sound off (turn on)'} title=${sound ? 'Sound on' : 'Sound off'} onClick=${toggleSound}>${sound ? ICON.soundOn : ICON.soundOff}</button>
        ${!room.game.over && !watching && html`<button type="button" class="btn sm icon" aria-label=${room.game.paused ? 'Resume' : 'Pause'} title=${room.game.paused ? 'Resume (Space)' : 'Pause (Space)'}
          onClick=${() => act(room.game.paused ? 'resume' : 'pause').catch(() => {})}>${room.game.paused ? ICON.play : ICON.pause}</button>`}
        ${isHost && html`<button type="button" class="btn sm icon" aria-label="Restart game" title="Restart game" onClick=${restart}>${ICON.restart}</button>`}
        ${isHost ? html`<button type="button" class="btn sm" onClick=${backToLobby}>Back to lobby</button>`
                 : html`<button type="button" class="btn sm" onClick=${leaveGame}>Leave</button>`}
      </div>`}
    </header>
    ${body}
  </div>${!inGame && !pastView && html`<footer class="site-foot"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></footer>`}${howTo && html`<${HowTo} live=${inGame && !room.game.over && !watching} onClose=${() => setHowTo(false)} />`}${code && (!online || updating) && html`<div class=${'offline' + (updating ? ' updating' : '')} role="status">${updating ? 'Sahanagrams is updating. Your game picks up again in a few seconds.' : 'Reconnecting…'}</div>`}</div>`;
}

// ───────────────────────── home
// Signed out: the sign-in screen (Google up front, or join a friend's game as a guest), unless they chose
// "Continue as guest" or sign in isn't set up. Signed in, or as a guest: the home screen (start a game,
// join one, and open public games on the right). An invite link (/ABCD) just offers that game.
function Home(props) {
  const { account, guest, joinCode } = props;
  if (!account) return null; // a moment, while we find out who's here
  if (account.pending) return html`<${PickUsername} suggest=${props.name} onDone=${props.onAccount} onSignOut=${props.onSignOut} />`;
  if (!account.user && account.google && !guest) return html`<${SignInScreen} ...${props} />`;
  // only an actual invite link gets the just-this-game view; typing a code and pressing Join goes straight in (Vaibhav, 2026-12-03)
  return html`<${HomeScreen} ...${props} fromLink=${!!codeFromPath() && joinCode === codeFromPath()} />`;
}

const GOOGLE_G = html`<svg viewBox="0 0 48 48" width="22" height="22" aria-hidden="true">
  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
</svg>`;

// the game code box with Join (the main action, and what Enter does) and a smaller Spectate
// the code, Join and Spectate on one line (Vaibhav, 2026-12-04, for a more compact home card); "Game code" is
// the box's placeholder, and its label is kept for screen readers
function JoinForm({ joinCode, setJoinCode, onJoin, onWatch }) {
  return html`<form onSubmit=${onJoin} class="join-form">
    <label for="code-input" class="sr-only">Game code</label>
    <div class="join-row">
      <input id="code-input" class="input code" placeholder="Game code" value=${joinCode} onInput=${(e) => setJoinCode(e.target.value)} maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go" />
      <button type="submit" class="btn primary">Join</button>
      <button type="button" class="btn spectate" onClick=${onWatch}>Spectate</button>
    </div>
  </form>`;
}
const NameField = ({ name, setName, autofocus }) => html`<div class="field">
  <label for="name-input">Your name</label>
  <input id="name-input" class="input" value=${name} onInput=${(e) => setName(e.target.value)} maxlength="16" autocomplete="nickname" autofocus=${autofocus} />
</div>`;

function SignInScreen({ name, setName, joinCode, setJoinCode, err, onJoin, onWatch, onHowTo, onSignIn, onGuest }) {
  return html`<section class="card narrow signin" aria-labelledby="signin-h">
    <h2 id="signin-h">Let’s play</h2>
    <button type="button" class="btn google" onClick=${onSignIn}>${GOOGLE_G}<span>Sign in with Google</span></button>
    <p class="note center">Keep your stats and start public games.</p>
    <div class="or" aria-hidden="true">or join a friend’s game as a guest</div>
    <${NameField} name=${name} setName=${setName} />
    <${JoinForm} joinCode=${joinCode} setJoinCode=${setJoinCode} onJoin=${onJoin} onWatch=${onWatch} />
    ${err && html`<p class="err" role="status">${err}</p>`}
    <p class="foot-links">
      <button type="button" class="linkish" onClick=${onGuest}>Continue as guest</button>
      <span aria-hidden="true">·</span>
      <button type="button" class="linkish" onClick=${onHowTo}>How to play</button>
    </p>
  </section>`;
}

function HomeScreen({ name, setName, joinCode, setJoinCode, err, onCreate, onJoin, onWatch, onHowTo, account, onSignIn, onSignOut, onPick, onOpenGame, fromLink }) {
  const user = account.user;
  // compact (Vaibhav, 2026-12-04): less space, the join form on one line, How to play and Sign out on one footer line
  const main = html`<section class="card narrow play-card" aria-labelledby="home-h">
    <h2 id="home-h">${user ? 'Hi, ' + user.username : 'Let’s play'}</h2>
    ${!user && html`<div class="field">
        <${NameField} name=${name} setName=${setName} autofocus />
        ${account.google && html`<p class="signin-hint">Playing as a guest. <button type="button" class="linkish" onClick=${onSignIn}>Sign in with Google</button> to keep your stats and start public games.</p>`}
      </div>`}
    ${!fromLink && html`<button type="button" class="btn primary" onClick=${onCreate}>Start a new game</button>
    <div class="or" aria-hidden="true">or join a friend’s</div>`}
    <${JoinForm} joinCode=${joinCode} setJoinCode=${setJoinCode} onJoin=${onJoin} onWatch=${onWatch} />
    ${fromLink && html`<button type="button" class="btn ghost" style="align-self:center" onClick=${() => { setJoinCode(''); history.replaceState(null, '', '/'); }}>Start my own game instead</button>`}
    ${err && html`<p class="err" role="status">${err}</p>`}
    <p class="play-foot"><button type="button" class="linkish howto-link" onClick=${onHowTo}>How to play</button>${user && html`<span class="signed-in"> · Signed in with Google · <button type="button" class="linkish" onClick=${onSignOut}>Sign out</button></span>`}</p>
  </section>`;
  if (fromLink) return main; // an invite link: just that game
  // the stats card sits under the play card (Vaibhav, 2026-12-03); signed out, it's a sign-in pitch (only where sign in is set up)
  const stats = (user || account.google) && html`<${StatsCard} user=${user} onSignIn=${onSignIn} onOpen=${onOpenGame} />`;
  return html`<div class="home"><div class="home-left">${main}${stats}</div><${OpenGames} signedIn=${!!user} canSignIn=${account.google} onSignIn=${onSignIn} onPick=${onPick} /></div>`;
}

// first sign in: the username is the only name other players ever see
function PickUsername({ suggest, onDone, onSignOut }) {
  const [u, setU] = useState(String(suggest || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16));
  const [err, setErr] = useState('');
  const save = async (e) => {
    e.preventDefault();
    try { await api('username', { username: u.trim() }); onDone(); } catch (x) { setErr(x.message); }
  };
  return html`<form class="card narrow" aria-labelledby="user-h" onSubmit=${save}>
    <h2 id="user-h">Pick a username</h2>
    <p class="note">It’s the only name other players will see. Letters, numbers and underscores.</p>
    <div class="field">
      <label for="username-input">Username</label>
      <input id="username-input" class="input" value=${u} onInput=${(e) => { setU(e.target.value); setErr(''); }} maxlength="16" autocomplete="username" autocapitalize="off" spellcheck="false" autofocus />
    </div>
    ${err && html`<p class="err" role="status">${err}</p>`}
    <button type="submit" class="btn primary">Save username</button>
    <button type="button" class="linkish howto-link" onClick=${onSignOut}>Cancel and sign out</button>
  </form>`;
}

// Public games anyone can join, on the right of the home screen. Checks every few seconds while the tab is open.
function OpenGames({ signedIn, canSignIn, onSignIn, onPick }) {
  const [list, setList] = useState(null);
  const [extra, setExtra] = useState(null); // the Debuts card: { debuts, wordsPlayed }, from the same check
  useEffect(() => {
    let t, dead = false;
    const load = () => {
      if (document.hidden) { t = setTimeout(load, 4000); return; }
      api('publicRooms', {}).then((d) => { if (!dead) { setList(d.rooms); setExtra({ debuts: d.debuts || [], wordsPlayed: d.wordsPlayed || 0 }); } }, () => {})
        .finally(() => { if (!dead) t = setTimeout(load, 4000); });
    };
    load();
    return () => { dead = true; clearTimeout(t); };
  }, []);
  const brief = (r) => [r.settings.bag === 'half' ? 'Half bag' : 'Full bag', r.settings.autoFlip ? 'Auto-flip ' + r.settings.autoFlip + 's' : 'No auto-flip'].join(' · ');
  const games = html`<section class="card open-games" aria-labelledby="open-h">
    <h2 id="open-h">Open games</h2>
    ${list === null ? html`<p class="note">Looking for games…</p>`
    : list.length ? html`<ul class="og-list">${list.map((r) => html`<li key=${r.code} class="og">
        <div class="og-main">
          <p class="og-title"><span class="og-code" aria-label=${'Game ' + r.code}>${tilesOf(r.code)}</span><span class=${'tag' + (r.open ? '' : ' dim')}>${r.phase === 'lobby' ? (r.open ? 'Waiting' : 'Full') : 'Playing'}</span></p>
          <p class="og-sub">${r.players.length}/${r.seats} players${r.watchers ? ' · ' + r.watchers + ' watching' : ''} · ${brief(r)}</p>
          <div class="og-roster">${(r.roster || []).map((p) => html`<div class="og-p">
            <span class="og-pn"><span class="og-name">${p.name}</span>${p.bot && BOT_ICON}</span>
            <span class=${'og-pr' + (p.rating == null ? ' none' : '')}>${p.rating != null ? p.rating : p.guest ? 'guest' : p.bot ? '' : 'new'}</span>
          </div>`)}</div>
        </div>
        <div class="og-actions">
          <button type="button" class="btn sm primary" onClick=${() => onPick(r.code, false)}>Join</button>
          <button type="button" class="spectate" onClick=${() => onPick(r.code, true)}>Spectate</button>
        </div>
      </li>`)}</ul>`
    : html`<div class="og-empty">
        <p>No open games right now.</p>
        <p class="note">${signedIn ? 'Start a game and set it to Public, and it shows up here for anyone to join.'
          : canSignIn ? html`<button type="button" class="linkish" onClick=${onSignIn}>Sign in</button> to start a public game.` : ''}</p>
      </div>`}
  </section>`;
  // the right column: open games, then debuts (Vaibhav, 2026-12-03)
  return html`<div class="home-right">${games}${extra && extra.debuts.length > 0 && html`<${Debuts} list=${extra.debuts} total=${extra.wordsPlayed} />`}</div>`;
}

// Debuts (Vaibhav, 2026-12-03): the last 5 words anyone (not bots) played for the first time on Sahanagrams,
// steals as the stolen word(s) → the new word with the added letters yellow, words from the middle all
// yellow (as in word histories), and how long ago; no names. Top right: how many words have been played.
const agoText = (t) => {
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + ' min ago' : s < 86400 ? Math.floor(s / 3600) + ' hr ago' : dayText(t);
};
function addedTiles(word, from) {
  const left = {};
  for (const w of from || []) for (const c of w) left[c] = (left[c] || 0) + 1;
  return html`<span class="mini" aria-label=${word}>${word.split('').map((c) => {
    const kept = left[c] > 0;
    if (kept) left[c]--;
    return html`<span class=${'l' + (kept ? '' : ' mid')}>${c}</span>`;
  })}</span>`;
}
function Debuts({ list, total }) {
  return html`<section class="card debuts" aria-labelledby="debuts-h">
    <div class="db-head"><h2 id="debuts-h">Debuts</h2>${total > 0 && html`<span class="db-count">${total.toLocaleString()} word${total === 1 ? '' : 's'} played</span>`}</div>
    <p class="db-sub">Words played for the first time on Sahanagrams</p>
    <ol class="db-list">${list.map((d, i) => html`<li key=${d.word} class=${'db' + (i === 0 ? ' newest' : '')}>
      <div class="db-w">${d.from && html`${d.from.map((f, j) => html`${j ? html`<span class="arr">+</span>` : ''}${tilesOf(f)}`)}`}<span class="to">${d.from && html`<span class="arr" aria-label="became">→</span>`}${addedTiles(d.word, d.from)}</span></div>
      <span class="db-when">${agoText(d.at)}</span>
    </li>`)}</ol>
  </section>`;
}

// ───────────────────────── stats card and past games (Vaibhav, 2026-12-03)
const DAY = 86400e3;
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
// Today / Yesterday / Dec 1
const dayText = (t) => { const d = Math.round((startOfDay(Date.now()) - startOfDay(t)) / DAY); return d === 0 ? 'Today' : d === 1 ? 'Yesterday' : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
const whenText = (t) => (t ? dayText(t) + ', ' + new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : 'a while ago');
const ordinal = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
const Delta = ({ d }) => (d == null ? html`<span class="delta none">unrated</span>`
  : html`<span class=${'delta ' + (d >= 0 ? 'up' : 'down')} aria-label=${(d >= 0 ? 'up ' : 'down ') + Math.abs(d)}>${d >= 0 ? '▲' : '▼'} ${Math.abs(d)}</span>`);
// a rating chart: the line, a dashed line at 1200 (where everyone starts), the latest point in yellow
function Spark({ vals, w = 200, h = 54 }) {
  if (!vals || vals.length < 2) {
    return html`<svg class="spark" width=${w} height=${h} viewBox=${`0 0 ${w} ${h}`} aria-hidden="true"><line x1="0" x2=${w} y1=${h / 2} y2=${h / 2} class="base" /><circle cx="5" cy=${h / 2} r="4" class="now" /></svg>`;
  }
  const lo = Math.min(...vals, 1200) - 20, hi = Math.max(...vals, 1200) + 20;
  const x = (i) => (i / (vals.length - 1)) * (w - 10) + 5, y = (v) => h - 5 - ((v - lo) / (hi - lo)) * (h - 10);
  const d = vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return html`<svg class="spark" width=${w} height=${h} viewBox=${`0 0 ${w} ${h}`} role="img" aria-label=${'Rating over your last ' + (vals.length - 1) + ' rated games'}>
    <line x1="0" x2=${w} y1=${y(1200)} y2=${y(1200)} class="base" />
    <path d=${`${d} L${x(vals.length - 1).toFixed(1)},${h} L${x(0).toFixed(1)},${h} Z`} class="area" />
    <path d=${d} class="line" />
    ${vals.slice(0, -1).map((v, i) => html`<circle cx=${x(i)} cy=${y(v)} r="2.4" class="dot" />`)}
    <circle cx=${x(vals.length - 1)} cy=${y(vals.at(-1))} r="4" class="now" />
  </svg>`;
}
const statBar = (games, wins, debuts, best) => html`<div class="sc-bar">${[[games, 'games'], [wins, 'wins'], [debuts, 'words debuted'], [best, 'best score']].map(([n, l]) => html`<div><b>${n}</b><span>${l}</span></div>`)}</div>`;

// Under the play card on the home screen: rating and its chart, games / wins / words debuted (words they played first on
// Sahanagrams; Vaibhav, 2026-12-04, replacing avg place) / best score, the last
// 5 games (tap one for its results), longest word and best steal. A new account: 1200 and "No games yet".
// Signed out: a faded example and Sign in with Google.
function StatsCard({ user, onSignIn, onOpen }) {
  if (!user) {
    return html`<section class="card stats-card" aria-labelledby="stats-h">
      <h2 id="stats-h">Your stats</h2>
      <div class="sc-ghost" aria-hidden="true">
        <div class="sc-rating"><div><div class="sc-r">1347</div><div class="sc-rl">Rating <${Delta} d=${24} /></div></div><${Spark} vals=${[1200, 1236, 1221, 1270, 1262, 1301, 1323, 1347]} /></div>
        ${statBar(14, 8, 9, 47)}
      </div>
      <p class="sc-pitch">Sign in to get a rating and keep your stats: games, wins, your best words and steals.</p>
      <button type="button" class="btn google" onClick=${onSignIn}>${GOOGLE_G}<span>Sign in with Google</span></button>
    </section>`;
  }
  const st = user.stats || {};
  const o = st.overall || { games: 0 };
  const hist = st.rating_history || [];
  const last = hist.length > 1 ? hist.at(-1) - hist.at(-2) : null;
  if (!o.games) {
    return html`<section class="card stats-card" aria-labelledby="stats-h">
      <h2 id="stats-h">Your stats</h2>
      <div class="sc-rating"><div><div class="sc-r">1200</div><div class="sc-rl">Rating <span class="delta none">starting</span></div></div><${Spark} vals=${[]} /></div>
      ${statBar(0, 0, 0, '–')}
      <div class="sc-empty"><p class="t">No games yet</p><p>Play your first game and it shows up here, with how it moves your rating. Everyone starts at 1200.</p></div>
    </section>`;
  }
  const steal = st.best_steal;
  return html`<section class="card stats-card" aria-labelledby="stats-h">
    <h2 id="stats-h">Your stats</h2>
    <div class="sc-rating"><div><div class="sc-r">${st.rating ?? 1200}</div><div class="sc-rl">Rating ${last != null ? html`<${Delta} d=${last} />` : html`<span class="delta none">starting</span>`}</div></div><${Spark} vals=${hist} /></div>
    ${statBar(o.games, o.wins, st.debuts || 0, o.best_score)}
    ${(st.recent || []).length > 0 && html`<div class="sc-recent"><h3>Recent games</h3>
      ${st.recent.map((g) => html`<button type="button" class="sc-game" onClick=${() => onOpen(g.gameid)} aria-label=${`${ordinal(g.place)} of ${g.players}, ${g.score} points, ${dayText(g.ended_at)}. See the results`}>
        <span class=${'sc-place' + (g.place === 1 ? ' first' : '')}>${ordinal(g.place)}</span>
        <span class="sc-what"><b>${g.score} pts</b> · ${g.players} players</span>
        <span class="sc-when">${dayText(g.ended_at)}</span>
        <${Delta} d=${g.rating_change} />
      </button>`)}</div>`}
    ${(st.longest_word || steal) && html`<div class="sc-bests">
      ${st.longest_word && html`<div><span class="sc-label">Longest word</span>${tilesOf(st.longest_word)}</div>`}
      ${steal && html`<div><span class="sc-label">Best steal <b>+${steal.swing}</b></span><span class="sc-steal">${steal.from.map((f, i) => html`${i ? html`<span class="arr">+</span>` : ''}${tilesOf(f)}`)}<span class="to"><span class="arr">→</span>${tilesOf(steal.word)}</span></span></div>`}
    </div>`}
  </section>`;
}

// A past game whose full end screen is gone (kept 30 days): the standings kept for good, laid out like the end screen.
const ENDED = { timer: 'Ended by the timer', manual: 'Ended early', no_words: 'No words left' };
function PastSummary({ s, onHome }) {
  const mine = s.seats.find((x) => x.me);
  const byPlace = [...s.seats].sort((a, b) => a.place - b.place || a.seat - b.seat);
  const swing = s.seats.filter((x) => x.best_steal).sort((a, b) => b.best_steal.swing - a.best_steal.swing || a.seat - b.seat)[0];
  const longest = s.longest_word && s.seats.find((x) => x.longest_word === s.longest_word);
  const mins = s.started_at ? Math.max(1, Math.round((s.ended_at - s.started_at) / 60000)) : null;
  const stealTiles = (b) => html`<span class="sc-steal">${b.from.map((f, i) => html`${i ? html`<span class="arr">+</span>` : ''}${tilesOf(f)}`)}<span class="to"><span class="arr">→</span>${tilesOf(b.word)}</span></span>`;
  return html`<section class="card past-summary" aria-labelledby="past-h">
    <div class="ps-head"><div><h2 id="past-h">Game results</h2>
      <p class="ps-sub">${[whenText(s.ended_at), mins && mins + ' min', s.num_players + ' players', s.bag === 'half' ? 'Half bag' : 'Full bag', ENDED[s.end_reason]].filter(Boolean).join(' · ')}</p></div>
      <button type="button" class="btn sm" onClick=${onHome}>Back home</button></div>
    ${mine && html`<div class="ps-you"><span class=${'sc-place' + (mine.place === 1 ? ' first' : '')}>${ordinal(mine.place)}</span><span class="t"><b>${mine.score} pts</b>${mine.rating_change != null ? ' · your rating moved' : ''}</span><${Delta} d=${mine.rating_change} /></div>`}
    <ol class="ps-list">${byPlace.map((x) => html`<li class=${x.me ? 'me' : ''}>
      <div class="ps-top"><span class=${'sc-place' + (x.place === 1 ? ' first' : '')}>${ordinal(x.place)}</span>
        <span class="ps-name">${x.name}${x.bot && BOT_ICON}${x.me && html`<span class="ps-you-tag">you</span>`}${x.left_early && html`<span class="badge dim">Left</span>`}</span>
        <span class="ps-pts">${x.score}</span>${x.rating_change != null ? html`<${Delta} d=${x.rating_change} />` : html`<span class="ps-nod"></span>`}</div>
      ${x.final_words ? x.final_words.length > 0 && html`<div class="ps-words">${x.final_words.map((w) => tilesOf(w))}</div>`
        : html`<p class="ps-count">${x.words_played} word${x.words_played === 1 ? '' : 's'} made</p>`}
    </li>`)}</ol>
    ${(longest || swing || (mine && mine.best_steal)) && html`<h3 class="modal-sub">Highlights</h3><div class="ps-hl">
      ${longest && html`<div><span class="sc-label">Longest word</span><span class="ps-hv">${tilesOf(s.longest_word)}<span class="who">${longest.name}</span></span></div>`}
      ${swing && html`<div><span class="sc-label">Biggest swing <b>+${swing.best_steal.swing}</b></span><span class="ps-hv">${stealTiles(swing.best_steal)}<span class="who">${swing.name}</span></span></div>`}
      ${mine && mine.best_steal && mine !== swing && html`<div><span class="sc-label">Your best steal <b>+${mine.best_steal.swing}</b></span><span class="ps-hv">${stealTiles(mine.best_steal)}</span></div>`}
    </div>`}
  </section>`;
}

// ───────────────────────── settings (host)
function Opt({ group, value, current, label, desc, onPick, big, disabled }) {
  const on = value === current;
  return html`<label class=${'opt' + (big ? ' big' : '') + (on ? ' on' : '') + (disabled ? ' disabled' : '')}>
    <input type="radio" name=${group} checked=${on} onChange=${onPick} disabled=${disabled} />
    ${desc ? html`<span><span>${label}</span><span class="desc">${desc}</span></span>` : label}
  </label>`;
}

function Settings({ s, set, label, onBack, onSave, signedIn }) {
  const up = (patch) => set({ ...s, ...patch });
  const o = (group, key, value, lbl, desc, big) => html`<${Opt} group=${group} value=${value} current=${s[key]} label=${lbl} desc=${desc} big=${big} onPick=${() => up({ [key]: value })} />`;
  return html`<section class="card" aria-labelledby="create-h">
    <h2 id="create-h">Game settings</h2>
    <fieldset><legend>Who can join</legend>
      <div class="opts two">
        <${Opt} big group="vis" value=${false} current=${!!s.public} label="Private" desc="Only people with the code or link" onPick=${() => up({ public: false })} />
        <${Opt} big group="vis" value=${true} current=${!!s.public} label="Public" disabled=${!signedIn && !s.public}
          desc=${signedIn || s.public ? 'Listed on the home page for anyone to join' : 'Sign in to start a public game'} onPick=${() => up({ public: true })} />
      </div>
    </fieldset>
    <fieldset><legend>Bag</legend>
      <div class="opts">
        ${o('bag', 'bag', 'full', 'Full bag · ' + bagSize('full') + ' tiles')}
        ${o('bag', 'bag', 'half', 'Half bag · ' + bagSize('half') + ' tiles')}
      </div>
    </fieldset>
    <fieldset><legend>If the flipper stalls, flip for them after</legend>
      <div class="opts">${[[0, 'Never'], [10, '10 seconds'], [30, '30 seconds']].map(([n, l]) => o('autoflip', 'autoFlip', n, l))}</div>
    </fieldset>
    <div class="actions">
      <button type="button" class="btn" onClick=${onBack}>Back</button>
      <button type="button" class="btn primary" onClick=${onSave}>${label}</button>
    </div>
  </section>`;
}

function settingLines(s, hasBots) {
  const lines = [
    s.public ? 'Public: listed on the home page for anyone to join' : 'Private: only people with the code or link can join',
    (s.bag === 'half' ? 'Half bag, ' : 'Full bag, ') + bagSize(s.bag) + ' tiles',
    s.autoFlip ? 'Auto-flip after ' + s.autoFlip + ' seconds' : 'No auto-flip',
  ];
  return lines;
}

// header icons (inline SVG, drawn in the text colour)
const svg = (body) => html`<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="currentColor">${body}</svg>`;
const ICON = {
  pause: svg(html`<rect x="6" y="5" width="4" height="14" rx="1.2" /><rect x="14" y="5" width="4" height="14" rx="1.2" />`),
  play: svg(html`<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.2-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" />`),
  soundOn: svg(html`<path d="M4 9h3.5L12 5v14l-4.5-4H4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />`),
  restart: svg(html`<path d="M5 12a7 7 0 1 0 2.05-4.95" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" /><path d="M4 4.5v4.5h4.5z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />`),
  eye: svg(html`<path d="M12 5.5C6.5 5.5 2.5 12 2.5 12s4 6.5 9.5 6.5 9.5-6.5 9.5-6.5-4-6.5-9.5-6.5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" /><circle cx="12" cy="12" r="3.2" />`),
  soundOff: svg(html`<path d="M4 9h3.5L12 5v14l-4.5-4H4z" /><path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />`),
};

// ───────────────────────── lobby
// the host removes someone; they can't rejoin this room
function kick(act, p, onErr = (m) => alert(m)) {
  if (confirm('Remove ' + p.name + ' from this game? They won’t be able to rejoin it.')) act('kick', { id: p.id }).catch((e) => onErr(e.message));
}
// a bot: straight away in the lobby, after a confirm mid-game
function dropBot(act, p, ask, onErr = (m) => alert(m)) {
  if (!ask || confirm('Remove ' + p.name + ' from this game?')) act('removeBot', { id: p.id }).catch((e) => onErr(e.message));
}
// The host removes someone by hovering their chip or card and clicking the × on its corner (Vaibhav, 2026-12-04,
// option B of three mockups). The chip or card gets class "removable"; touch screens always show the ×.
const cornerX = (p, onClick) => html`<button type="button" class="corner-x" aria-label=${'Remove ' + p.name} title="Remove from this game" onClick=${onClick}>×</button>`;
const STRENGTHS = [['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard']]; // bots, set one by one
function Lobby({ room, onLeave, onEdit, act }) {
  const [copied, setCopied] = useState('');
  const [err, setErr] = useState('');
  const isHost = room.hostId === room.me;
  const people = room.players.filter((p) => !p.left);
  const host = room.players.find((p) => p.id === room.hostId);
  const link = location.origin + '/' + room.code;
  const invite = 'Come play Sahanagrams with me! ' + link;
  const copy = () => {
    try { navigator.clipboard.writeText(invite).then(() => setCopied('yes'), () => setCopied('fail')); }
    catch { setCopied('fail'); }
  };
  const start = () => act('start').catch((e) => setErr(e.message));
  const addBot = () => { setErr(''); act('addBot').catch((e) => setErr(e.message)); };
  const setStrength = (id, strength) => act('botStrength', { id, strength }).catch((e) => setErr(e.message));
  const watching = room.watchers.some((w) => w.id === room.me);
  const setWatch = (play) => { setErr(''); act('watch', { play }).catch((e) => setErr(e.message)); };
  const canRemove = (p) => isHost && p.id !== room.me;
  const removeX = (p) => canRemove(p) && cornerX(p, () => (p.bot ? dropBot(act, p, false, setErr) : kick(act, p, setErr)));
  // two columns on wide screens (UI audit, Vaibhav, 2026-12-04): the code, invite and settings on the left;
  // players, watchers and the buttons on the right, so Start game is in view on a laptop. One column on phones.
  return html`<section class="card lobby" aria-labelledby="lobby-h">
    <div class="lobby-side">
    <div class="lobby-code">
      <h2 id="lobby-h">Game code</h2>
      <div class="code-tiles" aria-label=${room.code}>
        ${room.code.split('').map((c, i) => html`<span aria-hidden="true" style=${`transform:rotate(${ROT[i]}deg)`}>${c}</span>`)}
      </div>
      <button type="button" class="btn sm" style="font-weight:800" onClick=${copy}>${copied === 'yes' ? 'Copied!' : 'Copy invite'}</button>
      ${copied === 'fail' && html`<p class="invite-text">${invite}</p>`}
    </div>
    <div class="field lobby-settings" style="gap:8px">
      <h3>Settings</h3>
      <ul class="settings-list">${settingLines({ ...room.settings, public: room.public }, people.some((p) => p.bot)).map((l) => html`<li>${l}</li>`)}</ul>
    </div>
    </div>
    <div class="lobby-main">
    <div class="field" style="gap:10px">
      <h3>Players · ${people.length}</h3>
      <ul class="people">
        ${people.map((p) => html`<li key=${p.id} class=${(p.id === room.me ? 'me' : '') + (p.online ? '' : ' off') + (canRemove(p) ? ' removable' : '')}>
          ${p.name}${p.id === room.me ? ' (you)' : ''}${p.bot && BOT_ICON}${p.id === room.hostId && html`<span class="tag">Host</span>`}
          ${p.bot && !p.acct && isHost && html`<span class="strength" role="radiogroup" aria-label=${p.name + ' strength'}>
            ${STRENGTHS.map(([v, label]) => html`<button type="button" role="radio" aria-checked=${p.strength === v ? 'true' : 'false'}
              class=${p.strength === v ? 'on' : ''} onClick=${() => setStrength(p.id, v)}>${label}</button>`)}
          </span>`}
          ${p.bot && !p.acct && !isHost && html`<span class="tag dim">${(STRENGTHS.find(([v]) => v === p.strength) || STRENGTHS[1])[1]}</span>`}
          ${removeX(p)}
        </li>`)}
        ${isHost && people.length < MAX_SEATS && html`<li class="add"><button type="button" onClick=${addBot}>+ Add bot</button></li>`}
      </ul>
    </div>
    ${room.watchers.length > 0 && html`<div class="field" style="gap:10px">
      <h3>Watching · ${room.watchers.length}</h3>
      <ul class="people">
        ${room.watchers.map((w) => html`<li key=${w.id} class=${(w.id === room.me ? 'me' : '') + (w.online ? '' : ' off') + (canRemove(w) ? ' removable' : '')}>
          ${w.name}${w.id === room.me ? ' (you)' : ''}${w.id === room.hostId && html`<span class="tag">Host</span>`}
          ${removeX(w)}
        </li>`)}
      </ul>
    </div>`}
    <p class="seat-switch">${watching
      ? html`You’re watching. <button type="button" class="linkish" onClick=${() => setWatch(true)} disabled=${people.length >= MAX_SEATS}>Play instead</button>`
      : html`<button type="button" class="linkish" onClick=${() => setWatch(false)}>Just watch instead</button>`}</p>
    ${err && html`<p class="err" role="status">${err}</p>`}
    <div class="actions">
      <button type="button" class="btn" onClick=${onLeave}>Leave</button>
      ${isHost ? html`
        <button type="button" class="btn" onClick=${onEdit}>Edit settings</button>
        <button type="button" class="btn primary" onClick=${start} disabled=${people.length < 2}>Start game</button>`
      : html`<p class="waiting">Waiting for ${host ? host.name : 'the host'} to start…</p>`}
    </div>
    </div>
  </section>`;
}

// ───────────────────────── game
// a small robot after a bot's name, everywhere a bot is named (Vaibhav, 2026-12-04: instead of a "Bot" tag): Open games,
// the lobby, player cards, the end screen and past games. Its title says "Bot" for screen readers and on hover.
const BOT_ICON = html`<svg class="bot-ico" viewBox="0 0 16 16" width="13" height="13" role="img" aria-label="Bot"><title>Bot</title><rect x="2.5" y="5" width="11" height="8.5" rx="2.5" fill="currentColor" /><rect x="7.25" y="1.5" width="1.5" height="3.5" fill="currentColor" /><circle cx="8" cy="1.7" r="1.3" fill="currentColor" /><circle cx="6" cy="9.2" r="1.3" fill="#FFFDF5" /><circle cx="10" cy="9.2" r="1.3" fill="#FFFDF5" /></svg>`;
const tilesOf = (text) => html`<span class="mini">${text.split('').map((ch) => html`<span class="l">${ch}</span>`)}</span>`;

// A scrolling box gets the class "more" (a fade at the bottom, in styles.css) while there's more below it:
// the end screen on short screens, and the play by play (UI audit, 2026-12-04).
function useMoreBelow() {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => el.classList.toggle('more', el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    check();
    el.addEventListener('scroll', check);
    addEventListener('resize', check);
    return () => { el.removeEventListener('scroll', check); removeEventListener('resize', check); };
  });
  return ref;
}

// End of game: the leaderboard, the longest word on the table, and the steal that moved the scores most.
function Results({ room, onAgain }) {
  const g = room.game;
  const ref = useMoreBelow(); // a fade at the bottom while there's more below (only on screens too short to show it all)
  const you = (pid, name) => (pid === room.me ? 'You' : name);
  const board = room.players.map((p) => ({ p, pts: score(p) })).sort((a, b) => b.pts - a.pts);
  const rank = (i) => board.findIndex((r) => r.pts === board[i].pts) + 1; // ties share a place
  const all = room.players.flatMap((p) => p.words.map((w) => ({ p, w })));
  const maxLen = Math.max(0, ...all.map((x) => x.w.text.length));
  const longest = all.filter((x) => x.w.text.length === maxLen);
  const sw = g.bigSwing;
  const fromText = sw && sw.from.map((f) => (f.pid === sw.pid ? (sw.pid === room.me ? 'your own ' : 'their own ') : f.pid === room.me ? 'your ' : f.name + '’s ') + f.text).join(' + ');
  return html`<section class="results" ref=${ref} role="status" aria-labelledby="results-h">
    <div class="results-head"><div><h2 id="results-h">Game over</h2><p>${winnerText(room)} <span class="hint">Tap any word to see how it was made.</span></p></div>
      ${onAgain && html`<button type="button" class="btn primary sm" onClick=${onAgain}>Play again</button>`}</div>
    <ol class="board">${board.map((r, i) => html`<li key=${r.p.id} class=${rank(i) === 1 && r.pts > 0 ? 'top' : ''}>
      <span class="place">${rank(i)}</span><span class="who">${r.p.name}${r.p.id === room.me ? ' (you)' : ''}${r.p.bot && BOT_ICON}</span>
      <span class="n">${r.p.words.length} ${r.p.words.length === 1 ? 'word' : 'words'}</span><b>${r.pts}<small> pts</small></b>
    </li>`)}</ol>
    ${g.missed && html`<div class="award"><h3>Biggest missed word</h3>
      <div class="award-row">${tilesOf(g.missed.word)}<span>+${g.missed.word.length - 2}</span></div>
      <p>Nobody saw it: ${g.missed.mid ? g.missed.mid.split('').join(' ') + ' from the middle' : 'letters from the middle'}${g.missed.from.length ? ' plus ' + g.missed.from.join(' + ') : ''}.</p>
    </div>`}
    ${longest.length > 0 && html`<div class="award"><h3>Longest word</h3>
      ${longest.map((x) => html`<div class="award-row">${tilesOf(x.w.text)}<span>${you(x.p.id, x.p.name)} · ${maxLen} letters</span></div>`)}
    </div>`}
    ${sw && html`<div class="award"><h3>Biggest swing</h3>
      <div class="award-row">${sw.from.map((f) => tilesOf(f.text))}<span class="to"><span class="arrow">→</span>${tilesOf(sw.word)}</span></div>
      <p>${you(sw.pid, sw.name)} turned ${fromText} into ${sw.word}: ${/^(8|11|18)$|^8/.test(String(sw.swing)) ? 'an' : 'a'} ${sw.swing}-point swing.</p>
    </div>`}
  </section>`;
}

function winnerText(room) {
  const ps = room.players;
  const scores = ps.map(score);
  const top = Math.max(...scores);
  const winners = ps.filter((p, i) => scores[i] === top).map((p) => (p.id === room.me ? 'You' : p.name));
  const verdict = top <= 0 ? 'Nobody scored.'
    : winners.length > 1 ? 'Tie between ' + winners.join(' and ') + ' at ' + top + ' points.'
    : winners[0] === 'You' ? 'You win with ' + top + ' points!' : winners[0] + ' wins with ' + top + ' points.';
  return (room.game.endNote ? room.game.endNote + ' ' : '') + verdict;
}

const TILE_W = 48, TILE_H = 52; // revealed tile size at its biggest (matches .pool div in styles.css)
// A crowded middle (UI audit, Vaibhav chose "shrink and spread", 2026-12-04): tiles shrink as the middle fills,
// down to 30 px wide, so that scattered with a gap they all fit; at 25 tiles on a laptop they're still full size.
const poolTile = (box, n) => Math.max(30, Math.min(TILE_W, Math.floor(Math.sqrt((box.w * box.h) / Math.max(1, n)) / 1.45)));

// ───────────────────────── claim animation
// After every render, remember where each pool tile and each word's letters are on screen.
// When a new claim shows up in the log, fly copies of its tiles from where they were
// (pool tiles, and the stolen word's letters) into the new word. For steals, the tiles
// first gather in their old order (COVE + R), then slide into the new word's order.
function measure() {
  const pool = new Map(), words = new Map();
  const at = (el) => { const r = el.getBoundingClientRect(); return { left: r.left + scrollX, top: r.top + scrollY, width: r.width, height: r.height }; };
  for (const el of document.querySelectorAll('.pool [data-tid]')) pool.set(el.dataset.tid, { r: at(el), ch: el.textContent, rot: +el.dataset.rot || 0 });
  for (const el of document.querySelectorAll('[data-wid]')) words.set(el.dataset.wid, [...el.querySelectorAll('.l')].map((l) => ({ r: at(l), ch: l.textContent, rot: 0 })));
  return { pool, words };
}

function animateClaim(entry, before, poolNow) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const dest = [...document.querySelectorAll(`[data-wid="${entry.wid}"] .l`)];
  if (!dest.length) return;
  const stolen = (entry.stolen || []).flatMap((s) => before.words.get(s.wid) || []);
  const stillThere = new Set(poolNow.map((t) => t.id));
  const fromPool = [...before.pool].filter(([id]) => !stillThere.has(id)).map(([, v]) => v);
  const sources = [...stolen, ...fromPool]; // old order: the stolen word, then the new tiles
  const used = new Set();
  const steal = stolen.length > 0;
  const layer = document.createElement('div');
  layer.className = 'fly-layer';
  document.body.appendChild(layer);
  const d0 = dest[0].getBoundingClientRect();
  const gap = dest.length > 1 ? dest[1].getBoundingClientRect().left - d0.right : 4;
  let left = dest.length;
  dest.forEach((el, i) => {
    const d = el.getBoundingClientRect();
    const k = sources.findIndex((src, j) => !used.has(j) && src.ch === el.textContent);
    if (k >= 0) used.add(k);
    const src = k >= 0 ? sources[k] : { r: { left: d.left + scrollX, top: d.top + scrollY - 60, width: d.width, height: d.height }, rot: 0 };
    const from = `translate(${src.r.left - scrollX - d.left}px, ${src.r.top - scrollY - d.top}px) scale(${src.r.width / d.width}, ${src.r.height / d.height}) rotate(${src.rot}deg)`;
    const tile = document.createElement('span');
    tile.className = 'fly';
    tile.textContent = el.textContent;
    const cs = getComputedStyle(el); // match the word's tile (it's smaller when the table is crowded)
    Object.assign(tile.style, { left: d.left + 'px', top: d.top + 'px', width: d.width + 'px', height: d.height + 'px', fontSize: cs.fontSize, borderRadius: cs.borderRadius });
    layer.appendChild(tile);
    el.style.visibility = 'hidden';
    const ease = 'cubic-bezier(.3,.7,.3,1)';
    const frames = [{ transform: from, easing: ease }];
    if (steal) {
      // huddle: line up in the old order at the new word's spot, a little above it
      const huddle = `translate(${d0.left + (k >= 0 ? k : i) * (d.width + gap) - d.left}px, -14px)`;
      frames.push({ transform: huddle, offset: 0.38 }, { transform: huddle, offset: 0.62, easing: ease });
    }
    frames.push({ transform: 'none' });
    const a = tile.animate(frames, { duration: steal ? 1600 : 600, delay: steal ? 0 : i * 45, fill: 'both' });
    a.onfinish = a.oncancel = () => {
      el.style.visibility = '';
      if (--left === 0) layer.remove();
    };
  });
}

function useClaimAnimation(g) {
  const before = useRef(null);
  const lastId = useRef(undefined);
  useLayoutEffect(() => {
    const top = g.log[0];
    const id = top ? top.id : null;
    if (lastId.current !== undefined && id !== lastId.current && top && top.t === 'claim' && top.wid && before.current) {
      try { animateClaim(top, before.current, g.pool); } catch (e) { console.error(e); }
    }
    lastId.current = id;
    before.current = measure();
  });
}

// A soft "ding" for each flipped tile, made with Web Audio so there's no sound file.
// Browsers only allow sound after the person has clicked or typed, so the context is unlocked then.
let audio = null;
// Each browser remembers whether sound is on (it starts on).
let soundOn = localStorage.getItem('sg:sound') !== 'off';
function setSoundOn(on) { soundOn = on; try { localStorage.setItem('sg:sound', on ? 'on' : 'off'); } catch {} }
function unlockAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  if (!audio) audio = new AC();
  if (audio.state === 'suspended') audio.resume();
}
addEventListener('pointerdown', unlockAudio);
addEventListener('keydown', unlockAudio);
function ding() {
  if (!soundOn || !audio || audio.state !== 'running') return;
  const t = audio.currentTime;
  const out = audio.createGain();
  out.connect(audio.destination);
  out.gain.setValueAtTime(0.0001, t);
  out.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
  out.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
  for (const [f, v] of [[1318.5, 1], [2637, 0.35]]) { // E6 with a soft overtone, like a small bell
    const o = audio.createOscillator(), gv = audio.createGain();
    o.type = 'sine'; o.frequency.value = f; gv.gain.value = v;
    o.connect(gv).connect(out);
    o.start(t); o.stop(t + 0.95);
  }
}

function useFlipDing(g) {
  const last = useRef(g.lastFlip);
  useEffect(() => {
    if (g.lastFlip && g.lastFlip !== last.current) ding();
    last.current = g.lastFlip;
  }, [g.lastFlip]);
}

function Game({ room, act, watching, isHost, readOnly = false }) { // readOnly: a past game (no reacting)
  const g = room.game;
  const s = room.settings;
  const [input, setInput] = useState('');
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState(null); // id of the word whose history is open (while paused or at the end)
  const inputRef = useRef(null);
  useClaimAnimation(g);
  useFlipDing(g);

  // drop selections of words that have moved
  const allIds = new Set(room.players.flatMap((p) => p.words.map((w) => w.id)));

  // space pauses and resumes (words never have spaces, so it works in the word bar too)
  const togglePause = useRef(null);
  togglePause.current = () => {
    if (g.over || watching) return;
    act(g.paused ? 'resume' : 'pause').catch((err) => setMsg({ ok: false, text: err.message }));
  };

  // typing anywhere on the page goes into the word bar
  useEffect(() => {
    const onKey = (e) => {
      if (document.querySelector('.howto')) { // the how-to-play cards are open: keys are theirs, and none reach the word bar
        if (e.target && e.target.id === 'word-input') e.preventDefault();
        return;
      }
      const t = e.target;
      const field = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
      if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey && (!field || t.id === 'word-input')) {
        e.preventDefault();
        // mid-word, a space is a slip, not a pause (Vaibhav, 2026-12-04); words never have spaces, so it's dropped.
        // While paused the word bar is off, so Space still resumes.
        const box = inputRef.current;
        if (box && !box.disabled && box.value.trim()) return;
        if (!e.repeat) togglePause.current();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || field) return;
      if (/^[a-zA-Z]$/.test(e.key) || e.key === 'Enter') inputRef.current && inputRef.current.focus();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const bagEmpty = !g.bagLeft;
  const paused = !!g.paused && !g.over;
  const canHistory = paused || g.over || watching; // tapping a word shows its history instead of selecting it (watchers: always)
  useEffect(() => { if (history && (!canHistory || !allIds.has(history))) setHistory(null); }); // resumed, or the word's gone
  const myTurn = g.flipper === room.me;
  const flipper = room.players.find((p) => p.id === g.flipper);
  const canFlip = myTurn && !bagEmpty && !g.over && !paused && !watching;

  const submit = async (e) => {
    e.preventDefault();
    if (busy || g.over || paused) return;
    const word = input.toUpperCase().replace(/[^A-Z]/g, '');
    setBusy(true);
    try {
      if (!word) {
        // Enter with nothing typed only flips; off your turn (or if the turn just moved) it quietly does nothing
        if (bagEmpty || !myTurn) return;
        setMsg(null); setInput('');
        await act('flip').catch(() => {});
      } else {
        const r = await act('claim', { word });
        setInput('');
        setMsg({ ok: true, text: r.word + '! +' + r.pts + '.' + (g.bagLeft ? ' You flip next.' : '') });
      }
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
      inputRef.current && inputRef.current.focus();
    }
  };

  // while paused: undo a word, or accept one the word list turned down. The server marks which
  // moves can be overturned without touching anything since (e.undo, e.accept).
  const latestClaim = g.log.find((e) => e.t === 'claim');
  const latestWid = latestClaim && !latestClaim.undone ? latestClaim.wid : null; // highlighted in yellow
  const undo = (e) => {
    const who = e.pid === room.me ? 'your' : e.name + '’s';
    if (!confirm(`Undo ${who} ${e.word}? Its tiles go back where they came from.`)) return;
    act('undo', { id: e.id }).then(() => setMsg(null), (err) => setMsg({ ok: false, text: err.message }));
  };
  const accept = (e) => {
    const who = e.pid === room.me ? 'you' : e.name;
    if (!confirm(`Count ${e.word} as a word? It goes to ${who}, and counts as a word for the rest of this game.`)) return;
    act('accept', { id: e.id }).then(() => setMsg(null), (err) => setMsg({ ok: false, text: err.message }));
  };


  // emoji reactions: hover a word (or press and hold on a phone) for the +, pick one; tap a reaction to add or take back yours
  const [picker, setPicker] = useState(null); // id of the word whose reaction picker is open
  const press = useRef(null);                  // a touch long-press in progress
  const reacts = g.reacts || {};
  const nameOf = (id) => (id === room.me ? 'You' : ([...room.players, ...room.watchers].find((x) => x.id === id) || {}).name || 'Someone');
  const react = (wid, emoji) => {
    setPicker(null);
    act('react', { wid, emoji }).catch((e) => setMsg({ ok: false, text: e.message }));
    if (inputRef.current && !watching) inputRef.current.focus();
  };
  useEffect(() => {
    if (!picker) return;
    if (!allIds.has(picker)) { setPicker(null); return; } // the word's gone
    const away = (e) => { if (!e.target.closest('.wordbox.picking')) setPicker(null); };
    const esc = (e) => { if (e.key === 'Escape') setPicker(null); };
    document.addEventListener('pointerdown', away);
    addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); removeEventListener('keydown', esc); };
  });
  // the picker opens up and to the left of the +; near the left edge of the cards it'd be cut off, so it opens to the right instead
  useLayoutEffect(() => {
    const el = picker && document.querySelector('.wordbox.picking .react-pick');
    const box = el && el.closest('.players');
    if (!el || !box) return;
    // offsetWidth, not the on-screen size: the picker is mid pop-in (scaled down) at this point
    const left = el.parentElement.getBoundingClientRect().right + 8 - el.offsetWidth;
    if (left < box.getBoundingClientRect().left + 4) el.classList.add('to-right');
  }, [picker]);
  const longPress = (wid) => ({
    onPointerDown: (e) => {
      if (e.pointerType !== 'touch') return;
      clearTimeout(press.current && press.current.t);
      press.current = { wid, t: setTimeout(() => { press.current.fired = true; setPicker(wid); }, 450) };
    },
    onPointerUp: () => press.current && clearTimeout(press.current.t),
    onPointerCancel: () => press.current && clearTimeout(press.current.t),
    onContextMenu: (e) => e.preventDefault(),
  });
  // when anyone adds a reaction, its emoji float up from the word (on the table, or its play-by-play line)
  const prevReacts = useRef(null);
  useEffect(() => {
    const prev = prevReacts.current;
    prevReacts.current = reacts;
    if (!prev) return;
    for (const wid of Object.keys(reacts)) for (const [k, e] of REACT_EMOJI) {
      if (((reacts[wid] || {})[k] || []).length > (((prev[wid] || {})[k]) || []).length) burst(wid, e);
    }
  }, [g.reacts]);
  const pressedLong = () => { const was = press.current && press.current.fired; if (was) press.current = null; return was; };
  const ordered = [...room.players.filter((p) => p.id === room.me), ...room.players.filter((p) => p.id !== room.me)];

  // revealed tiles: each new tile gets a loose spot in the open area, away from the others,
  // and keeps it until it's claimed (positions in % of the area so they survive resizes)
  const poolRef = useRef(null);
  const [box, setBox] = useState({ w: 600, h: 300 });
  useEffect(() => {
    if (!poolRef.current || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => { const { width, height } = e.contentRect; if (width && height) setBox({ w: width, h: height }); });
    ro.observe(poolRef.current);
    return () => ro.disconnect();
  }, []);
  // late in a big game the words may not fit: shrink the tiles a step or two until they do
  const playersRef = useRef(null);
  const logRef = useMoreBelow(); // the play by play fades out at the bottom while there's more below
  // the box under the word bar shows the play by play or the chat (Vaibhav, 2026-12-05, option A of the mockups),
  // remembered in this browser. Messages only show on the Chat tab; on the other, a count of new ones from others.
  const [tab, setTab] = useState(() => (localStorage.getItem('sg:logtab') === 'chat' ? 'chat' : 'pbp'));
  const chat = g.chat || [];
  const lastAt = chat.length ? chat[chat.length - 1].at : 0;
  const seenAt = useRef(lastAt); // what's already there when the page opens counts as seen
  if (tab === 'chat') seenAt.current = Math.max(seenAt.current, lastAt);
  const unread = tab === 'chat' ? 0 : chat.filter((m) => m.at > seenAt.current && m.pid !== room.me).length;
  const pickTab = (t) => { setTab(t); try { localStorage.setItem('sg:logtab', t); } catch {} };
  useLayoutEffect(() => fitWords(playersRef.current));
  useEffect(() => {
    const on = () => fitWords(playersRef.current);
    addEventListener('resize', on);
    return () => removeEventListener('resize', on);
  }, []);

  const spotsRef = useRef({});
  const spots = spotsRef.current;
  for (const id of Object.keys(spots)) if (!g.pool.some((t) => t.id === id)) delete spots[id];
  // each new tile takes the most open spot of many tried, and keeps it (as % of the area) until claimed
  const tw = poolTile(box, g.pool.length), th = Math.round(tw * TILE_H / TILE_W);
  for (const t of g.pool) {
    if (spots[t.id]) continue;
    const mx = Math.min(45, (tw / 2 + 6) / box.w * 100), my = Math.min(45, (th / 2 + 8) / box.h * 100);
    let best = null;
    for (let k = 0; k < 150; k++) {
      const c = { x: mx + Math.random() * (100 - 2 * mx), y: my + Math.random() * (100 - 2 * my) };
      let near = Infinity;
      for (const o of Object.values(spots)) near = Math.min(near, Math.hypot((o.x - c.x) * box.w / 100, (o.y - c.y) * box.h / 100));
      if (!best || near > best.near) best = { ...c, near };
      if (near > tw * 1.6) break;
    }
    spots[t.id] = { x: best.x, y: best.y };
  }

  const left = useCountdown(g.endsAt);
  const turnText = g.over ? 'Game finished'
    : paused ? 'Paused'
    : bagEmpty ? (left != null ? `The bag is empty. Game ends in ${left}s` : 'The bag is empty. Keep calling words!')
    : myTurn && !watching ? 'Your turn: press Enter to flip'
    : (flipper ? flipper.name : 'Someone') + ' is about to flip…';

  return html`<div class="game">
    ${history && canHistory && html`<${WordHistory} origins=${g.origins || {}} wid=${history} word=${(room.players.flatMap((p) => p.words).find((w) => w.id === history) || {}).text} me=${room.me} onClose=${() => setHistory(null)}
      reacts=${reacts} nameOf=${nameOf} onReact=${readOnly ? null : react} readOnly=${readOnly} />`}
    <main class=${'left' + (g.over ? ' done' : '')}>
      ${g.over && html`<${Results} room=${room} onAgain=${isHost ? () => act('restart').catch(() => {}) : null} />`}
      ${paused && html`<div class="over" role="status"><b>Paused</b>
        <span>${g.paused.pid === room.me ? 'You paused the game.' : g.paused.name + ' paused the game.'}${g.log.some((e) => e.undo || e.accept) ? ' Fix a word in the play by play: undo one that shouldn’t count, or accept one the word list missed.' : ''} Tap a word to see how it was made.</span>
        ${!watching && html`<button type="button" class="btn primary sm resume" onClick=${() => act('resume').catch((e) => setMsg({ ok: false, text: e.message }))}>Resume</button>`}
      </div>`}
      ${!g.over && html`<section class="tiles" aria-label="Tiles">
        <div class="bag" aria-hidden="true">
          ${g.layout.slice(g.total - g.bagLeft).map(([x, y, r]) => html`<div style=${`left:${x}%;top:${y}%;transform:translate(-50%,-50%) rotate(${r}deg)`}></div>`)}
        </div>
        <div class=${'pool' + (paused ? ' down' : '')} ref=${poolRef} style=${`--tw:${tw}px;--th:${th}px`}>
          ${g.pool.map((t) => {
            const sp = spots[t.id] || { x: 50, y: 50 };
            return html`<div key=${t.id} data-tid=${t.id} data-rot=${t.rot || 0} class=${t.id === g.lastFlip ? 'new' : ''}
              style=${`left:calc(${sp.x}% - ${tw / 2}px);top:calc(${sp.y}% - ${th / 2}px);transform:rotate(${t.rot || 0}deg)`}>${t.ch}</div>`;
          })}
        </div>
        <div class="turn-row">
          <p class=${'turn' + (canFlip ? ' mine' : '')}>${turnText}</p>
          ${bagEmpty && !g.over && !watching && html`<button type="button" class="btn ghost" onClick=${() => act('end').catch((e) => setMsg({ ok: false, text: e.message }))}>Nobody can make a word? End it</button>`}
        </div>
      </section>`}

      ${!g.over && watching && html`<${Watching} room=${room} act=${act} />`}
      ${!g.over && !watching && html`<section class="claim" aria-labelledby="claim-h">
        <h2 id="claim-h" class="sr">Call a word</h2>
        <form class="bar" onSubmit=${submit}>
          <label for="word-input" class="sr">Word</label>
          <input id="word-input" ref=${inputRef} value=${input} onInput=${(e) => setInput(e.target.value)} autocomplete="off" autocorrect="off"
            autocapitalize="characters" spellcheck="false" autofocus disabled=${paused} placeholder=${paused ? 'Paused' : canFlip ? 'Type a word, or Enter to flip' : 'Type a word…'} />
          <button type="submit" disabled=${paused}>Claim</button>
        </form>
        ${!g.over && html`<div class="keys" aria-hidden="true">
          ${!paused && html`<span><kbd>⏎ Enter</kbd>${canFlip ? 'flip or claim' : 'claim'}</span>`}
          <span><kbd>␣ Space</kbd>${paused ? 'resume' : 'pause'}</span>
        </div>`}
        ${msg && html`<p class=${'msg' + (msg.ok ? ' ok' : '')} role="status">${msg.text}</p>`}
      </section>`}

      <section class="log" aria-labelledby="log-h">
        ${readOnly ? html`<h2 id="log-h">Play by play</h2>` : html`<div class="log-tabs" role="tablist" aria-label="Play by play or chat">
          <button type="button" role="tab" id="log-h" aria-selected=${tab === 'pbp' ? 'true' : 'false'} class=${tab === 'pbp' ? 'on' : ''} onClick=${() => pickTab('pbp')}>Play by play</button>
          <button type="button" role="tab" aria-selected=${tab === 'chat' ? 'true' : 'false'} class=${tab === 'chat' ? 'on' : ''} onClick=${() => pickTab('chat')}>Chat${unread > 0 && html`<span class="unread" aria-label=${unread + ' new'}>${unread > 9 ? '9+' : unread}</span>`}</button>
        </div>`}
        ${tab === 'chat' && !readOnly ? html`<${ChatFeed} room=${room} act=${act} nameOf=${nameOf} wordBar=${inputRef} />` : html`<ol ref=${logRef}>${g.log.map((e) => html`<li key=${e.id} data-lwid=${e.wid} class=${e.undone ? 'undone' : e.t === 'rejected' ? 'rejected' : ''}>
          <span class="txt">${logText(e, room.me)}</span>
          ${e.undone && html`<span class="note">undone${e.undone.name ? ' by ' + e.undone.name : ''}</span>`}
          ${e.accepted && !e.undone && html`<span class="note">accepted${e.accepted.name ? ' by ' + e.accepted.name : ''}</span>`}
          ${paused && !watching && e.undo && html`<button type="button" class="undo" onClick=${() => undo(e)}>Undo</button>`}
          ${paused && !watching && e.accept && html`<button type="button" class="undo accept" onClick=${() => accept(e)}>Accept</button>`}
          ${e.t === 'claim' && e.wid && html`<${ReactBar} rx=${reacts[e.wid]} me=${room.me} nameOf=${nameOf} word=${e.word} onReact=${(k) => react(e.wid, k)} readOnly=${readOnly} />`}
        </li>`)}</ol>`}
      </section>
    </main>

    <section class="right" aria-labelledby="table-h">
      <h2 id="table-h" class="sr">Words</h2>
      <div class="players" ref=${playersRef}>
        ${ordered.map((p) => {
          const flipping = p.id === g.flipper && !g.over && !bagEmpty;
          const removable = isHost && !p.left && p.id !== room.me && !readOnly;
          return html`<section key=${p.id} class=${'player' + (flipping ? ' flipping' : '') + (p.online && !p.left ? '' : ' off') + (removable ? ' removable' : '')}>
            ${removable && cornerX(p, () => (p.bot ? dropBot(act, p, true) : kick(act, p)))}
            <div class="player-head">
              <div>
                <h3>${p.name}${p.id === room.me ? ' (you)' : ''}</h3>${p.bot && BOT_ICON}
                ${p.bot && !p.acct && html`<span class="tag dim bot-level">${(STRENGTHS.find(([v]) => v === p.strength) || STRENGTHS[1])[1]}</span>`}
                ${flipping && html`<span class="turn-dot" role="img" aria-label="Flipping" title="Their turn to flip"></span>`}
                ${p.left && html`<span class="badge dim">Left</span>`}
              </div>
              <span class="score">${score(p)}<small> pts</small></span>
            </div>
            <div class="words">
              ${p.words.map((w) => {
                const rx = reacts[w.id] || {};
                return html`<div key=${w.id} class=${'wordbox' + (picker === w.id ? ' picking' : '')}>
                  <button type="button" data-wid=${w.id} class=${'word' + (w.id === latestWid ? ' latest' : '') + (canHistory ? ' can-history' : '')}
                    aria-label=${canHistory ? 'History of ' + w.text : w.text + (p.id === room.me ? ' (yours)' : ', ' + p.name + '’s')}
                    title=${canHistory ? 'See how ' + w.text + ' was made' : undefined} ...${longPress(w.id)}
                    onClick=${() => { if (pressedLong()) return; if (canHistory) setHistory(w.id); }}>
                    <span>${w.text.split('').map((ch) => html`<span class="l">${ch}</span>`)}</span>
                  </button>
                  ${!readOnly && html`<button type="button" class="react-add" aria-label=${'React to ' + w.text} aria-expanded=${picker === w.id ? 'true' : 'false'} title="React"
                    onClick=${() => setPicker(picker === w.id ? null : w.id)}>+</button>`}
                  ${picker === w.id && html`<div class="react-pick" role="group" aria-label=${'Reactions for ' + w.text}>
                    ${REACT_EMOJI.map(([k, e, label]) => {
                      const mine = (rx[k] || []).includes(room.me);
                      return html`<button type="button" class=${mine ? 'on' : ''} aria-pressed=${mine ? 'true' : 'false'} aria-label=${label} title=${label} onClick=${() => react(w.id, k)}>${e}</button>`;
                    })}
                  </div>`}
                </div>`;
              })}
            </div>
          </section>`;
        })}
      </div>
    </section>
  </div>`;
}

// A word's reactions on a play-by-play line or a word-history step: a pill per emoji (tap to add or take
// back yours; hover for who) and a + (on hover; always on touch screens) that opens the four inline.
function ReactBar({ rx = {}, me, nameOf, word, onReact, readOnly = false }) {
  const [open, setOpen] = useState(false);
  const shown = REACT_EMOJI.filter(([k]) => rx[k] && rx[k].length);
  if (readOnly) { // a past game: the reactions, nothing to tap
    return shown.length ? html`<span class="rx has">${shown.map(([k, e, label]) => html`<span key=${k} class="react-pill" title=${rx[k].map(nameOf).join(', ')} aria-label=${label + ' from ' + rx[k].map(nameOf).join(', ')}>${e}<span>${rx[k].length}</span></span>`)}</span>` : null;
  }
  const pick = (k) => { setOpen(false); onReact(k); };
  return html`<span class=${'rx' + (shown.length ? ' has' : '') + (open ? ' open' : '')}>
    ${open ? REACT_EMOJI.map(([k, e, label]) => html`<button type="button" key=${k} class=${'rx-pick' + ((rx[k] || []).includes(me) ? ' on' : '')} aria-label=${label} title=${label} onClick=${() => pick(k)}>${e}</button>`)
      : shown.map(([k, e, label]) => {
        const mine = rx[k].includes(me);
        const who = rx[k].map(nameOf).join(', ');
        return html`<button type="button" key=${k} class=${'react-pill' + (mine ? ' mine' : '')} title=${who} aria-label=${label + ' from ' + who + (mine ? '. Tap to take yours back' : '. Tap to add yours')} onClick=${() => onReact(k)}>${e}<span>${rx[k].length}</span></button>`;
      })}
    <button type="button" class="react-more" aria-label=${open ? 'Close reactions' : 'React to ' + word} aria-expanded=${open ? 'true' : 'false'} onClick=${() => setOpen(!open)}>${open ? '×' : '+'}</button>
  </span>`;
}

// Emoji floating up from a word when someone reacts: from the word on the table, or else its play-by-play line.
function burst(wid, emoji) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const el = document.querySelector(`.players [data-wid="${wid}"]`) || document.querySelector(`.log [data-lwid="${wid}"]`);
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (!r.width) return;
  const b = document.createElement('div');
  b.className = 'burst';
  b.style.left = r.left + r.width / 2 + 'px';
  b.style.top = r.top + 'px';
  for (const [x, delay] of [[-10, 0], [8, 120], [-2, 240]]) {
    const s = document.createElement('span');
    s.textContent = emoji;
    s.style.setProperty('--x', x + 'px');
    s.style.animationDelay = delay + 'ms';
    b.appendChild(s);
  }
  document.body.appendChild(b);
  setTimeout(() => b.remove(), 1600);
}

// The reactions anyone can add to a word: [key the server knows, emoji, name for screen readers]
const REACT_EMOJI = [['clap', '👏', 'Applause'], ['wow', '😮', 'Wow'], ['heart', '❤️', 'Love'], ['angry', '😠', 'Angry']];

// The Chat tab (Vaibhav, 2026-12-05): moves, reactions and messages from players and watchers, oldest first with the
// newest at the bottom, and a box to send one. Typing here never reaches the word bar (the page only steers keys
// there when no box has focus); Esc goes back to the word bar.
const CHAT_SHOWN = 150;
function ChatFeed({ room, act, nameOf, wordBar }) {
  const g = room.game;
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [sending, setSending] = useState(false);
  const listRef = useRef(null);
  const stick = useRef(true); // following the newest (scrolled to the bottom)
  const emoji = Object.fromEntries(REACT_EMOJI.map(([k, e]) => [k, e]));
  const items = [
    ...g.log.filter((e) => e.t === 'claim' || e.t === 'rejected' || e.t === 'end').map((e) => ({ k: 'move', at: e.at || 0, id: e.id, e })),
    ...(g.rxLog || []).map((r, i) => ({ k: 'rx', at: r.at, id: 'x' + i + r.at, r })),
    ...(g.chat || []).map((m) => ({ k: 'msg', at: m.at, id: m.id, m })),
  ].sort((a, b) => a.at - b.at).slice(-CHAT_SHOWN);
  useLayoutEffect(() => { const el = listRef.current; if (el && stick.current) el.scrollTop = el.scrollHeight; });
  const onScroll = () => { const el = listRef.current; stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8; };
  const send = async (e) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || sending) return;
    setSending(true); setErr('');
    try { await act('chat', { text: t }); setText(''); stick.current = true; }
    catch (x) { setErr(x.message); }
    finally { setSending(false); }
  };
  const words = (s) => s.split(/\b([A-Z]{2,})\b/).map((p, i) => (i % 2 ? html`<b>${p}</b>` : p)); // the words in bold
  return html`<ol class="feed" ref=${listRef} onScroll=${onScroll} aria-live="polite">
      ${items.length === 0 && html`<li class="sys empty">No messages yet. Say hi!</li>`}
      ${items.map((x) => x.k === 'move' ? html`<li key=${x.id} class=${'sys' + (x.e.undone ? ' undone' : '')}><span class="dot"></span><span>${words(logText(x.e, room.me))}${x.e.undone ? ' (undone)' : ''}</span></li>`
        : x.k === 'rx' ? html`<li key=${x.id} class="crx">${nameOf(x.r.pid)} reacted ${emoji[x.r.emoji]}${x.r.word && html` to <b>${x.r.word}</b>`}</li>`
        : html`<li key=${x.id} class=${'cm' + (x.m.pid === room.me ? ' me' : '')}>
            ${x.m.pid !== room.me && html`<span class="who">${x.m.name}${x.m.watcher && html`<span class="eye"> · watching</span>`}</span>`}
            <span class="bub">${x.m.text}</span></li>`)}
    </ol>
    ${err && html`<p class="err chat-err" role="status">${err}</p>`}
    <form class="chat-in" onSubmit=${send}>
      <label for="chat-input" class="sr-only">Message everyone</label>
      <input id="chat-input" class="chat-box" maxlength="200" autocomplete="off" placeholder="Message everyone…" value=${text}
        onInput=${(e) => { setText(e.target.value); setErr(''); }}
        onKeyDown=${(e) => { if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); wordBar.current && !wordBar.current.disabled && wordBar.current.focus(); } }} />
      <button type="submit" class="btn send" disabled=${!text.trim() || sending}>Send</button>
    </form>`;
}

// Picks the biggest word-tile size at which every player's words fit without scrolling.
// Set on the element directly (Preact leaves it alone, since the className it renders never changes).
// Word tiles fit exactly (UI audit, Vaibhav, 2026-12-04; replacing three fixed sizes, which dropped 6 players to the
// smallest as soon as the middle size overflowed by a few pixels, and left 2 players' tiles small): the biggest tile
// from 36 down to 19 px wide that fits, found by halving (about 5 layouts). The cards get slimmer below 27 and 23 px.
const LW_MAX = 36, LW_MIN = 19;
function fitWords(el) {
  if (!el) return;
  const set = (w) => {
    el.style.setProperty('--lw', w + 'px');
    el.classList.toggle('big', w > 30); el.classList.toggle('tight', w < 27); el.classList.toggle('slim', w < 23);
  };
  const fits = () => el.scrollHeight <= el.clientHeight + 1;
  set(LW_MAX);
  if (fits()) return;
  let lo = LW_MIN, hi = LW_MAX; // lo is taken to fit (if even it doesn't, the column scrolls)
  while (hi - lo > 1) { const m = (lo + hi) >> 1; set(m); if (fits()) lo = m; else hi = m; }
  set(lo);
}

// While paused, tapping a word shows how it was made: the first word from the middle, then each
// steal or extension, oldest first. Branches (two words stolen together) are folded into the timeline.
function wordSteps(origins, wid) {
  const steps = [], seen = new Set();
  const walk = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const o = origins[id];
    if (!o) return;
    for (const f of o.from) walk(f.wid);
    steps.push({ id, ...o });
  };
  walk(wid);
  return steps.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}
// The word's tiles, with the ones from the middle marked (the letters not covered by the words it was built from).
function stepTiles(o) {
  const left = {};
  for (const f of o.from) for (const ch of f.text) left[ch] = (left[ch] || 0) + 1;
  return html`<span class="mini">${o.word.split('').map((ch) => {
    const old = left[ch] > 0;
    if (old) left[ch]--;
    return html`<span class=${'l' + (old ? '' : ' mid')}>${ch}</span>`;
  })}</span>`;
}
// A word's definition, looked up once per page (definitions don't change).
const defCache = new Map();
const lookUp = (word) => {
  if (!defCache.has(word)) defCache.set(word, api('define', { word }).catch((e) => { defCache.delete(word); throw e; }));
  return defCache.get(word);
};
function useDefinition(word) {
  const [d, setD] = useState(null); // null while loading, then { senses, base } (senses empty if none)
  useEffect(() => {
    if (!word) return;
    let live = true;
    setD(null);
    lookUp(word).then((r) => live && setD(r), () => live && setD({ senses: [], failed: true }));
    return () => { live = false; };
  }, [word]);
  return d;
}

// The definition above the word's history: grouped by part of speech, like a dictionary.
function Definition({ word }) {
  const d = useDefinition(word);
  if (!d) return html`<div class="defn loading" aria-label="Looking up the definition"><span></span><span></span></div>`;
  if (!d.senses.length) return html`<p class="defn none">${d.failed ? 'Couldn’t look up ' + word + ' just now.' : 'No definition for ' + word + ' in our dictionary.'}</p>`;
  const groups = [];
  for (const x of d.senses) {
    const last = groups[groups.length - 1];
    if (last && last.pos === x.pos) last.defs.push(x.def);
    else groups.push({ pos: x.pos, defs: [x.def] });
  }
  return html`<div class="defn">
    ${d.base && html`<p class="defn-base">A form of <b>${d.base}</b></p>`}
    ${groups.map((g) => html`<div class="defn-group" key=${g.pos}>
      <p class="pos">${g.pos}</p>
      <ol>${g.defs.map((t) => html`<li>${t}</li>`)}</ol>
    </div>`)}
  </div>`;
}

function WordHistory({ origins, wid, word, me, onClose, reacts = {}, nameOf, onReact, readOnly = false }) {
  const steps = wordSteps(origins, wid);
  const last = steps[steps.length - 1];
  const text = word || (last && last.word) || '';
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    if (ref.current) ref.current.focus();
    return () => removeEventListener('keydown', onKey);
  }, []);
  const who = (pid, name) => (pid === me ? 'You' : name);
  const whose = (f, o) => (f.pid === o.pid ? (o.pid === me ? 'your own ' : 'their own ') : f.pid === me ? 'your ' : (f.name || '?') + '’s ') + f.text;
  const line = (o) => {
    if (!o.from.length) return who(o.pid, o.name) + ' made ' + o.word + ' from the middle';
    const own = o.from.every((f) => f.pid === o.pid);
    return who(o.pid, o.name) + (own ? ' extended ' : ' stole ') + o.from.map((f) => whose(f, o)).join(' + ') + ' + ' + o.mid.split('').join(' ') + ' → ' + o.word;
  };
  return html`<div class="modal-back" onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section class="modal" role="dialog" aria-modal="true" aria-labelledby="hist-h" tabindex="-1" ref=${ref}>
      <div class="modal-head">
        <h2 id="hist-h" class="word-title" aria-label=${text}>${tilesOf(text)}</h2>
        <button type="button" class="chip-x" aria-label="Close" onClick=${onClose}>×</button>
      </div>
      ${text && html`<${Definition} word=${text} />`}
      <h3 class="modal-sub">How it was made</h3>
      ${steps.length ? html`<ol class="hist">${steps.map((o, i) => html`<li key=${o.id}>
        <span class="n">${i + 1}</span>
        <div class="step"><p>${line(o)}</p><div class="step-row">${stepTiles(o)}${(onReact || readOnly) && html`<${ReactBar} rx=${reacts[o.id]} me=${me} nameOf=${nameOf} word=${o.word} onReact=${(k) => onReact && onReact(o.id, k)} readOnly=${readOnly} />`}</div></div>
      </li>`)}</ol>`
      : html`<p>This word was made before word histories were kept.</p>`}
    </section>
  </div>`;
}

// Whole seconds until a local-clock deadline, re-rendering a few times a second while it runs.
function useCountdown(endsAt) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!endsAt) return;
    const t = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [endsAt]);
  return endsAt ? Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)) : null;
}

// shown to watchers during a game: who else is watching, and a way to play in the next game
function Watching({ room, act }) {
  const me = room.watchers.find((w) => w.id === room.me);
  const full = room.players.filter((p) => !p.left).length >= MAX_SEATS;
  return html`<div class="watching" role="status">
    <b>You’re watching.</b>
    ${me && (me.next
      ? html`<span class="next">You’ll play next game. <button type="button" class="linkish" onClick=${() => act('watch', { play: false }).catch(() => {})}>Keep watching</button></span>`
      : html`<button type="button" class="btn sm" disabled=${full} onClick=${() => act('watch', { play: true }).catch(() => {})}>Play next game</button>`)}
  </div>`;
}

// header chip: an eye and how many are watching; tap it for their names (floats, takes no room)
function WatchCount({ room, act, isHost }) {
  const [open, setOpen] = useState(false);
  const names = room.watchers.map((w) => w.name + (w.id === room.me ? ' (you)' : ''));
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (!e.target.closest('.watch-count')) setOpen(false); };
    addEventListener('pointerdown', close);
    return () => removeEventListener('pointerdown', close);
  }, [open]);
  return html`<div class="watch-count">
    <button type="button" class="btn sm" aria-expanded=${open ? 'true' : 'false'} aria-label=${names.length + ' watching: ' + names.join(', ')}
      title=${'Watching: ' + names.join(', ')} onClick=${() => setOpen(!open)}>${ICON.eye}<span>${names.length}</span></button>
    ${open && html`<div class="watch-pop" role="status"><b>Watching</b>${room.watchers.map((w, i) => html`<div class="wp-row">${names[i]}
      ${isHost && w.id !== room.me && html`<button type="button" class="chip-x" aria-label=${'Remove ' + w.name} title="Remove from this game" onClick=${() => kick(act, w)}>×</button>`}</div>`)}</div>`}
  </div>`;
}

render(html`<${App} />`, document.getElementById('app'));

// ───────────────────────── how to play (home screen link and the "?" in the game header)
// Three cards are little tile animations (a timeline of frames: each tile's spot, face up or down,
// highlighted); the last two are still pictures. With reduced motion, each animation shows its last frame.
const DW = 460, DH = 200, DT = 38; // demo stage size, and one tile step

// Each step lists only what changes; tiles and the rest carry over from the step before.
function timeline(steps) {
  let tiles = {}, keep = {};
  return steps.map(({ ms, instant, enter, tiles: t = {}, ...rest }) => {
    const next = {};
    for (const id of new Set([...Object.keys(tiles), ...Object.keys(t)])) next[id] = { ...tiles[id], ...t[id] };
    tiles = next; keep = { ...keep, ...rest };
    return { ...keep, ms, instant: !!instant, enter: !!enter, tiles };
  });
}
const row = (word, x, y, extra = {}) => Object.fromEntries(word.split('').map((ch, i) => [ch, { x: x + i * DT, y, r: 0, ...extra }]));
const typing = (word, ms = 260) => word.split('').map((_, i) => ({ ms: i === word.length - 1 ? 450 : ms, typed: word.slice(0, i + 1) }));

const FLIP_BAG = [[40, 40, -8], [62, 32, 6], [84, 44, -3], [52, 62, 4], [76, 60, -6], [98, 64, 8], [38, 84, 2], [62, 86, -4], [88, 84, 5], [108, 42, -2]];
const FLIP_SPOTS = { R: [190, 30, -6], A: [290, 64, 5], N: [380, 24, -3], I: [232, 112, 4] };
const RAIN_SPOTS = { R: [40, 24, -5], A: [130, 58, 6], I: [52, 98, 3], N: [164, 10, -4] };
const DEMOS = {
  flip: {
    letters: { R: 'R', A: 'A', N: 'N', I: 'I', b4: '', b5: '', b6: '', b7: '', b8: '', b9: '' },
    chips: true,
    frames: timeline([
      { ms: 700, instant: true, dot: 0, tiles: Object.fromEntries(['R', 'A', 'N', 'I', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9'].map((id, i) => {
        const [x, y, r] = FLIP_BAG[i]; return [id, { x, y, r, s: 0.5, down: true, hl: false }];
      })) },
      ...['R', 'A', 'N', 'I'].map((ch, i, all) => {
        const [x, y, r] = FLIP_SPOTS[ch];
        return { ms: i === 3 ? 2400 : 1000, dot: (i + 1) % 2, tiles: { [ch]: { x, y, r, s: 1, down: false, hl: true }, ...(i ? { [all[i - 1]]: { hl: false } } : {}) } };
      }),
    ]),
  },
  make: {
    letters: { R: 'R', A: 'A', I: 'I', N: 'N' },
    bar: true,
    labels: [['Your words', 270, 40]],
    frames: timeline([
      { ms: 800, instant: true, typed: '', caption: '', tiles: Object.fromEntries(Object.entries(RAIN_SPOTS).map(([ch, [x, y, r]]) => [ch, { x, y, r, s: 1, hl: false }])) },
      ...typing('RAIN'),
      { ms: 350, enter: true },
      { ms: 2600, typed: '', caption: 'You flip next.', tiles: row('RAIN', 270, 64, { hl: true }) },
    ]),
  },
  steal: {
    letters: { R: 'R', A: 'A', I: 'I', N: 'N', G: 'G' },
    bar: true,
    labels: [['Sahana', 270, 14], ['You', 270, 124]],
    frames: timeline([
      { ms: 700, instant: true, typed: '', tiles: { ...row('RAIN', 270, 36, { s: 1, hl: false }), G: { x: 90, y: 50, r: -4, s: 0.6, o: 0, hl: false } } },
      { ms: 900, tiles: { G: { s: 1, o: 1, hl: true } } },
      ...typing('GRAIN'),
      { ms: 350, enter: true },
      { ms: 750, typed: '', tiles: { ...row('RAIN', 250, 80), G: { x: 250 + 4 * DT, y: 80, r: 0, hl: false } } }, // gather in the old order: R A I N + G
      { ms: 2600, tiles: row('GRAIN', 270, 146, { hl: true }) },                                                  // then into GRAIN
    ]),
  },
};
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// Scales the fixed-size stage down to fit narrow screens.
function Stage({ children }) {
  const ref = useRef(null);
  const [k, setK] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    const fit = () => setK(Math.min(1, el.clientWidth / DW));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return html`<div class="stage-wrap" ref=${ref} style=${`height:${Math.round(DH * k)}px`}>
    <div class="stage" style=${`transform:scale(${k})`}>${children}</div>
  </div>`;
}

function Demo({ name }) {
  const d = DEMOS[name];
  const [i, setI] = useState(0);
  const still = reducedMotion();
  useEffect(() => {
    if (still) return;
    const t = setTimeout(() => setI((i + 1) % d.frames.length), d.frames[i].ms);
    return () => clearTimeout(t);
  }, [i]);
  const f = d.frames[still ? d.frames.length - 1 : i];
  return html`<${Stage}>
    <div class=${'demo' + (f.instant ? ' instant' : '')} aria-hidden="true">
      ${(d.labels || []).map(([t, x, y]) => html`<span class="demo-label" style=${`left:${x}px;top:${y}px`}>${t}</span>`)}
      ${d.chips && ['You', 'Sahana'].map((n, k) => html`<span class="demo-chip" style=${`left:${20 + k * 92}px;top:160px`}>${f.dot === k && html`<span class="turn-dot"></span>`}${n}</span>`)}
      ${d.bar && html`<span class=${'demo-bar' + (f.enter ? ' enter' : '')}>${f.typed ? html`${f.typed}<i class="caret"></i>` : html`<em>Type a word…</em>`}</span>`}
      ${f.caption && html`<span class="demo-label caption" style="left:270px;top:112px">${f.caption}</span>`}
      ${Object.entries(f.tiles).map(([id, t]) => html`<div key=${id} class=${'demo-t' + (t.down ? ' down' : '') + (t.hl ? ' hl' : '')}
        style=${`transform:translate(${t.x}px,${t.y}px) rotate(${t.r || 0}deg) scale(${t.s ?? 1});opacity:${t.o ?? 1}`}>${t.down ? '' : d.letters[id]}</div>`)}
    </div>
  <//>`;
}

const demoTiles = (word, from) => stepTiles({ word, from: from ? [{ text: from }] : [] });
const HOWTO = [
  { h: 'Take turns flipping tiles into the middle.', p: 'On your turn, press Enter to flip.', demo: 'flip' },
  { h: 'See a word? Type it out!', p: 'No need to wait for your turn. The first one to type it wins it. Words need 3 or more letters.', demo: 'make' },
  { h: 'Make a longer word from someone’s whole word plus tiles from the middle. It’s yours now.', p: 'Just type the new word; the game works out what you’re stealing.', demo: 'steal' },
  { h: 'A steal has to change the word, not just add an ending.', small: 'The host can turn these limits off.',
    still: () => html`<ul class="howto-still steals">${[['RAINS', false, 'just a plural'], ['RAINED', false, 'just a tense'], ['GRAIN', true, 'a new word']].map(([w, ok, why]) => html`<li>
      ${demoTiles('RAIN', 'RAIN')}<span class="arrow">→</span>${demoTiles(w, 'RAIN')}<span class=${'verdict' + (ok ? ' ok' : '')}>${ok ? '✓' : '✗'} ${why}</span>
    </li>`)}</ul>` },
  { h: 'Each word scores its length minus 2.', p: 'Steal long words, and keep yours from getting stolen.',
    still: () => html`<ul class="howto-still scores">${[['CAT', 1], ['RAIN', 2], ['GRAIN', 3]].map(([w, n]) => html`<li>
      ${tilesOf(w)}<span class="pts">${n} ${n === 1 ? 'point' : 'points'}</span>
    </li>`)}</ul>` },
];

function HowTo({ onClose, live }) {
  const [n, setN] = useState(0);
  const ref = useRef(null);
  const c = HOWTO[n], last = n === HOWTO.length - 1;
  const go = (k) => setN((m) => Math.max(0, Math.min(HOWTO.length - 1, m + k)));
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
    };
    addEventListener('keydown', onKey);
    if (ref.current) ref.current.focus();
    return () => removeEventListener('keydown', onKey);
  }, []);
  return html`<div class="modal-back" onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section class="modal howto" role="dialog" aria-modal="true" aria-labelledby="howto-h" tabindex="-1" ref=${ref}>
      <div class="modal-head">
        <h2 id="howto-h">How to play</h2>
        <button type="button" class="chip-x" aria-label="Close" onClick=${onClose}>×</button>
      </div>
      ${live && html`<p class="howto-live">The game keeps going.</p>`}
      ${c.demo ? html`<${Demo} key=${c.demo} name=${c.demo} />` : c.still()}
      <div class="howto-copy" aria-live="polite">
        <h3>${c.h}</h3>
        ${c.p && html`<p>${c.p}</p>`}
        ${c.small && html`<p class="small">${c.small}</p>`}
      </div>
      <div class="howto-nav">
        <button type="button" class="btn sm" style=${n ? '' : 'visibility:hidden'} onClick=${() => go(-1)}>Back</button>
        <span class="dots" aria-label=${'Step ' + (n + 1) + ' of ' + HOWTO.length}>${HOWTO.map((_, k) => html`<i class=${k === n ? 'on' : ''}></i>`)}</span>
        <button type="button" class="btn sm primary" onClick=${() => (last ? onClose() : go(1))}>${last ? 'Let’s play' : 'Next'}</button>
      </div>
    </section>
  </div>`;
}
