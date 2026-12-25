#!/usr/bin/env bash
# Start SingSync AI: one process serves the API, the WebSocket and the built frontend.
set -euo pipefail
cd "$(dirname "$0")/backend"

if [ ! -f ../frontend/dist/index.html ]; then
  echo "frontend/dist is missing - build it first: cd frontend && npm install && npm run build" >&2
  exit 1
fi

exec python3 -m uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-8000}"
