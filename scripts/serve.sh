#!/usr/bin/env bash
#
# One-shot: build the frontend, serve the whole app (SPA + API + media) from the
# backend on a single port, and expose it on the internet via a Cloudflare quick
# tunnel. Intended for your GPU server with Ollama already running.
#
#   ./scripts/serve.sh
#
# Useful env vars:
#   HOST                     interface to bind (default 127.0.0.1 — loopback
#                            only, so the app is reachable through an SSH
#                            tunnel but not from the network)
#   PUBLIC=1                 also open a Cloudflare quick tunnel, putting the
#                            app on the open internet. Off by default: binding
#                            to loopback would be pointless if a tunnel then
#                            published that same port to the world.
#   PORT                     port to serve on (default 8000)
#   MIRABOOK_OLLAMA_MODEL    model to use (default gemma2:27b)
#   MIRABOOK_OLLAMA_HOST     Ollama URL (default http://localhost:11434)
#   MIRABOOK_BASIC_AUTH      "user:pass" pairs, comma-separated — required; the
#                            server refuses to start without it (dev without
#                            auth: uv run uvicorn)
#   SKIP_BUILD=1             reuse an existing frontend/dist
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8000}"
HOST="${HOST:-127.0.0.1}"
# backend/.env beats this default: an exported env var would shadow the file in
# pydantic-settings, so take the file's value first, as with the auth line below.
if [ -z "${MIRABOOK_OLLAMA_MODEL:-}" ]; then
  MIRABOOK_OLLAMA_MODEL="$(grep -E '^MIRABOOK_OLLAMA_MODEL=' "$ROOT/backend/.env" 2>/dev/null | tail -1 | cut -d= -f2-)"
fi
export MIRABOOK_OLLAMA_MODEL="${MIRABOOK_OLLAMA_MODEL:-gemma2:27b}"
export MIRABOOK_OLLAMA_HOST="${MIRABOOK_OLLAMA_HOST:-http://localhost:11434}"
export MIRABOOK_STATIC_DIR="$ROOT/frontend/dist"

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
warn() { printf '\033[33m%s\033[0m\n' "$1"; }

bold "Translation model: $MIRABOOK_OLLAMA_MODEL"

# --- preflight ---
command -v uv >/dev/null || { echo "uv not found — install from https://docs.astral.sh/uv/"; exit 1; }
command -v pnpm >/dev/null || { echo "pnpm not found"; exit 1; }

if ! curl -sf "$MIRABOOK_OLLAMA_HOST/api/tags" >/dev/null 2>&1; then
  warn "WARNING: Ollama not reachable at $MIRABOOK_OLLAMA_HOST — start it first (ollama serve)."
else
  if ! curl -sf "$MIRABOOK_OLLAMA_HOST/api/tags" | grep -q "\"$MIRABOOK_OLLAMA_MODEL\""; then
    warn "Model '$MIRABOOK_OLLAMA_MODEL' not found in Ollama — pull it: ollama pull $MIRABOOK_OLLAMA_MODEL"
  fi
fi

# Several readers share this server, so the password is what keeps strangers
# out. Required, not recommended: take it from the environment or backend/.env,
# and export it either way — the health probe below needs it.
if [ -z "${MIRABOOK_BASIC_AUTH:-}" ]; then
  MIRABOOK_BASIC_AUTH="$(grep -E '^MIRABOOK_BASIC_AUTH=' "$ROOT/backend/.env" 2>/dev/null | tail -1 | cut -d= -f2-)"
  export MIRABOOK_BASIC_AUTH
fi
if [ -z "${MIRABOOK_BASIC_AUTH:-}" ]; then
  echo "MIRABOOK_BASIC_AUTH is not set — refusing to start without a password." >&2
  echo "Either export MIRABOOK_BASIC_AUTH=alice:pass-one,bob:pass-two," >&2
  echo "or put that line in backend/.env." >&2
  echo "(For dev without auth: cd backend && uv run uvicorn app.main:app --reload)" >&2
  exit 1
fi

# --- build frontend ---
if [ -z "${SKIP_BUILD:-}" ]; then
  bold "Building frontend…"
  ( cd "$ROOT/frontend" && pnpm install --silent && pnpm build )
fi

# --- start backend (serves SPA + API + media) ---
bold "Starting backend on :$PORT (app + API)…"
( cd "$ROOT/backend" && uv run uvicorn app.main:app --host "$HOST" --port "$PORT" ) &
BACK=$!

cleanup() { kill "$BACK" 2>/dev/null || true; [ -n "${TUN:-}" ] && kill "$TUN" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

# Wait for the backend. Pass Basic-auth creds to the probe so it isn't rejected
# by the very auth we just enabled.
HEALTH_AUTH=()
[ -n "${MIRABOOK_BASIC_AUTH:-}" ] && HEALTH_AUTH=(-u "${MIRABOOK_BASIC_AUTH%%,*}")
HEALTH_BODY=""
for _ in $(seq 1 60); do
  # The body is kept, not discarded: it reports whether the model loaded.
  if HEALTH_BODY="$(curl -sf "${HEALTH_AUTH[@]}" "http://localhost:$PORT/api/health")"; then
    READY=1
    break
  fi
  kill -0 "$BACK" 2>/dev/null || { echo "Backend process exited — see the log above."; exit 1; }
  sleep 1
done
if [ -z "${READY:-}" ]; then
  echo "Backend did not become healthy in time. If MIRABOOK_BASIC_AUTH is set,"
  echo "make sure it is exported in this shell (export MIRABOOK_BASIC_AUTH=user:pass)."
  exit 1
fi
bold "Backend up at http://localhost:$PORT"
# The health probe's ensure_ready is what loads the model into Ollama, so its
# report card is the honest "loaded" marker.
if printf '%s' "$HEALTH_BODY" | grep -q '"status": *"ok"'; then
  MODEL="$(printf '%s' "$HEALTH_BODY" | grep -o '"model": *"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
  printf '\033[1;32m✓ Model %s loaded and ready\033[0m\n' "${MODEL:-$MIRABOOK_OLLAMA_MODEL}"
else
  DETAIL="$(printf '%s' "$HEALTH_BODY" | grep -o '"detail": *"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
  printf '\033[1;31m✗ Model not ready: %b\033[0m\n' "${DETAIL:-health check gave no detail}"
fi

# --- reach it from elsewhere ---
#
# A tunnel reaches the app over loopback from this same machine, so opening one
# undoes the loopback bind entirely. That has to be asked for, not assumed.
if [ -z "${PUBLIC:-}" ]; then
  bold "Bound to $HOST:$PORT — not reachable from the internet."
  echo "To read it from another machine, forward the port over SSH:"
  echo "  ssh -N -L $PORT:localhost:$PORT $(whoami)@$(hostname)"
  echo "then open http://localhost:$PORT there."
  echo
  echo "To publish it instead, re-run with PUBLIC=1."
  wait "$BACK"
elif command -v cloudflared >/dev/null; then
  bold "Opening a public Cloudflare tunnel (Ctrl-C to stop everything)…"
  cloudflared tunnel --url "http://localhost:$PORT"
else
  warn "PUBLIC=1 but cloudflared is not installed — no public URL created."
  echo "Install it for an instant https link:"
  echo "  macOS:  brew install cloudflared"
  echo "  Linux:  https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
  echo "Then re-run, or expose port $PORT with your own tunnel / reverse proxy."
  wait "$BACK"
fi
