cd "$GITHUB_WORKSPACE/apps/web"
npx vite --port 5173 --host 127.0.0.1 > /tmp/vite.log 2>&1 &
cd "$GITHUB_WORKSPACE" && node /tmp/t/tour.mjs
