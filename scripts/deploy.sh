#!/bin/bash
# npm run deploy: runs every test (unit, server and browser), and only if they all pass, pushes,
# deploys to Railway, and waits until the new version is live. Pushing alone doesn't deploy
# (the Railway GitHub app isn't installed), so this is the way to ship.
set -e
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null
SITE=https://sahanagrams.vaibhavramamoorthy.com

if [ -n "$(git status --porcelain)" ]; then
  echo "There are uncommitted changes. Commit them first, so what's tested is what ships."
  exit 1
fi

npm run check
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
