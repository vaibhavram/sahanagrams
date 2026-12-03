#!/bin/bash
# npm run deploy: runs every test (unit, server and browser), and only if they all pass, pushes,
# deploys to Railway, and waits until the new version is live. Pushing alone doesn't deploy
# (the Railway GitHub app isn't installed), so this is the way to ship.
#
# Before restarting the live server it waits (up to DEPLOY_WAIT minutes, default 20) until no game is
# being played, so nobody's game is interrupted. `npm run deploy -- --now` skips the wait. Games that
# are on when it restarts still survive: they're saved, the pages say "updating", and the downtime
# counts as a pause.
set -e
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null
SITE=https://sahanagrams.com

if [ -n "$(git status --porcelain)" ]; then
  echo "There are uncommitted changes. Commit them first, so what's tested is what ships."
  exit 1
fi

git fetch -q origin main
echo "Shipping:"
git log --oneline origin/main..HEAD
echo

npm run check

# wait for a quiet moment: /status counts games in progress (only counts, nothing else)
if [ "$1" != "--now" ]; then
  wait_min=${DEPLOY_WAIT:-20}
  for i in $(seq 0 $((wait_min * 4))); do
    games=$(curl -fsS "$SITE/status" 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(j.games+" "+j.players)}catch{console.log("0 0")}})' || echo "0 0")
    set -- $games
    [ "$1" = 0 ] && break
    if [ "$i" = $((wait_min * 4)) ]; then echo "Still $1 game(s) going after $wait_min minutes; deploying anyway (they'll pick up after the restart)."; break; fi
    [ $((i % 2)) = 0 ] && echo "Waiting for $1 game(s) to finish ($2 player(s))…"
    sleep 15
  done
fi

git push
railway redeploy --service sahanagrams --from-source --yes
sleep 5 # the new deployment takes a moment to show up in the list

status=""
for i in $(seq 1 60); do
  status=$(railway deployment list --service sahanagrams --json 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let j=[];try{j=JSON.parse(d)}catch{}console.log((j[0]||(j.deployments||[])[0]||{}).status||"")})' || true)
  echo "deploy: $status"
  case "$status" in
    SUCCESS) break ;;
    FAILED|CRASHED) echo "The deploy failed. See: railway logs --service sahanagrams"; exit 1 ;;
  esac
  sleep 10
done
[ "$status" = SUCCESS ] || { echo "Gave up waiting for the deploy."; exit 1; }
curl -fsS "$SITE/healthz" >/dev/null && echo "Live: $SITE"
