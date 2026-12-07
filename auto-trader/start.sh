#!/bin/bash
# ─────────────────────────────────────────────────────────
# Portfolio Assistant — Auto-Trader Launcher
#
# Starts IB Gateway (via IBC) and the auto-trader Node.js service.
# Designed for macOS with IBC installed at ~/ibc/.
#
# Prerequisites:
#   1. IB Gateway installed: ~/Applications/IB Gateway 10.x/
#   2. IBC installed at ~/ibc/ with config.ini configured
#   3. npm install already run in this directory
# ─────────────────────────────────────────────────────────

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

PORT="${PORT:-3001}"

# ── Colors ──
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo -e "${GREEN}🚀 Starting Portfolio Assistant Auto-Trader${NC}"
echo ""

# ── Check prerequisites ──

if [ ! -f "$HOME/ibc/config.ini" ]; then
  echo -e "${RED}❌ Missing ~/ibc/config.ini${NC}"
  echo "   Configure IBC with your IB paper trading credentials."
  exit 1
fi

# ── Load nvm if available (needed for launchd which has bare PATH) ──
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

if [ ! -f "node_modules/.package-lock.json" ]; then
  echo -e "${YELLOW}📦 Installing Node.js dependencies...${NC}"
  npm install
fi

if [ ! -d "dist" ]; then
  echo -e "${YELLOW}🔨 Building auto-trader service...${NC}"
  npm run build
fi

# ── Reclaim service port if a stale process is holding it ──
listener_pids="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN || true)"
if [ -n "$listener_pids" ]; then
  echo -e "${YELLOW}⚠️  Port $PORT is already in use${NC}"

  running_our_service="no"
  while IFS= read -r pid; do
    [ -z "$pid" ] && continue
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    if echo "$cmd" | grep -Eq "star-automation-regular/auto-trader.*dist/(auto-trader/src/)?index\\.js|node( .*)?dist/(auto-trader/src/)?index\\.js"; then
      running_our_service="yes"
      break
    fi
  done <<< "$listener_pids"

  if [ "$running_our_service" = "yes" ]; then
    # Service is already running. With KeepAlive=true launchd only calls start.sh
    # after the process exits — so this only happens if called manually while the
    # service is already up. Wait for it to exit naturally (or be killed externally),
    # then fall through to restart. This prevents an infinite KeepAlive restart loop.
    echo -e "${GREEN}✅ Auto-trader already running on port $PORT${NC}"
    echo "   Waiting for existing process to exit before restarting..."
    while lsof -tiTCP:"$PORT" -sTCP:LISTEN > /dev/null 2>&1; do
      sleep 5
    done
    echo "   Process exited — proceeding with restart."
  else
    echo "   Attempting to stop stale listener(s): $listener_pids"
    echo "$listener_pids" | xargs kill -TERM 2>/dev/null || true

    for _ in 1 2 3 4 5; do
      sleep 1
      if ! lsof -tiTCP:"$PORT" -sTCP:LISTEN > /dev/null 2>&1; then
        break
      fi
    done

    if lsof -tiTCP:"$PORT" -sTCP:LISTEN > /dev/null 2>&1; then
      echo "   Listener still active; forcing stop."
      lsof -tiTCP:"$PORT" -sTCP:LISTEN | xargs kill -KILL 2>/dev/null || true
      sleep 1
    fi

    if lsof -tiTCP:"$PORT" -sTCP:LISTEN > /dev/null 2>&1; then
      echo -e "${RED}❌ Unable to free port $PORT${NC}"
      exit 1
    fi
  fi
fi

# ── Start IB Gateway via IBC (macOS) ──

IBC_GATEWAY_SCRIPT="$HOME/ibc/gatewaystartmacos.sh"
IB_GATEWAY_PORT="${IB_GATEWAY_PORT:-4002}"

ib_gateway_running() {
  local pid cmd
  pid="$(lsof -tiTCP:"$IB_GATEWAY_PORT" -sTCP:LISTEN 2>/dev/null | head -n 1)"
  [ -z "$pid" ] && return 1

  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  echo "$cmd" | grep -qi "java" || return 1
  # A Gateway started by IBC has jts/ibgateway/tws in its command line; one launched from the app
  # (Applications/IB Gateway 10.x/IB Gateway 10.x-1.app/.../JavaApplicationStub) only has "IB Gateway"
  # (with a space). Missing that match made this script think NO Gateway was running, so it skipped
  # the stop step and launched a SECOND Gateway next to it — two sessions fighting over one paper
  # login ("Existing session detected", code 10197 "competing live session", code 200 lookups) — Dec 1 2026.
  echo "$cmd" | grep -Eqi "ibgateway|ib gateway|jts|tws" || return 1

  return 0
}

# Stop the Gateway listening on $IB_GATEWAY_PORT and WAIT for it to exit. SIGTERM lets the Gateway log
# out of IB cleanly (its own "Shutdown progress" took ~12s in the IBC logs); a fixed 5s before SIGKILL
# cut that short, leaving the old session alive on IB's side and tripping "Existing session detected"
# on the relaunch. Escalate to SIGKILL only after the grace period.
stop_ib_gateway() {
  local pid="$1" waited=0 grace="${IB_GATEWAY_STOP_GRACE_SECONDS:-45}"
  kill -TERM "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$grace" ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo -e "${YELLOW}⚠️  Gateway (PID $pid) still running after ${grace}s — force killing${NC}"
    kill -KILL "$pid" 2>/dev/null || true
    sleep 2
  else
    echo "   Gateway exited cleanly after ${waited}s"
  fi
  # Give IB's servers a moment to release the old session before a new login.
  sleep 5
}

if [ -f "$IBC_GATEWAY_SCRIPT" ]; then
  # Always kill the existing IB Gateway and restart it fresh via IBC.
  # Reusing a running Gateway after an auto-trader restart causes session
  # degradation — the order engine stops responding (no PreSubmitted events)
  # even though the TCP connection appears healthy. A fresh Gateway process
  # guarantees a clean order engine for each auto-trader session.
  if ib_gateway_running; then
    echo -e "${YELLOW}⚠️  Existing IB Gateway found — stopping it for a clean restart...${NC}"
    gw_pid="$(lsof -tiTCP:"$IB_GATEWAY_PORT" -sTCP:LISTEN 2>/dev/null | head -n 1)"
    if [ -n "$gw_pid" ]; then
      stop_ib_gateway "$gw_pid"
    fi
    echo -e "   Stopped old IB Gateway (PID $gw_pid)"
  fi

  echo -e "${GREEN}📡 Starting IB Gateway via IBC...${NC}"
  # Launch detached so Gateway survives even if this shell exits.
  nohup "$IBC_GATEWAY_SCRIPT" -inline >/tmp/ibc-launch.out.log 2>/tmp/ibc-launch.err.log &
  IBC_PID=$!
  echo -e "   IBC PID: $IBC_PID"

  # Wait for Gateway to initialize
  echo -e "${YELLOW}⏳ Waiting 30s for IB Gateway to start...${NC}"
  sleep 30

  if ib_gateway_running; then
    echo -e "${GREEN}✅ IB Gateway is listening on port $IB_GATEWAY_PORT${NC}"
  else
    echo -e "${YELLOW}⚠️  IB Gateway did not appear on port $IB_GATEWAY_PORT yet${NC}"
    echo "   Check /tmp/ibc-launch.err.log and ~/ibc/logs/* for login issues."
  fi
else
  echo -e "${YELLOW}⚠️  IBC not found at ~/ibc/gatewaystartmacos.sh${NC}"
  echo "   Start IB Gateway manually. The auto-trader will auto-connect when ready."
  echo ""
fi

# ── Start auto-trader Node.js service ──

echo -e "${GREEN}🤖 Starting auto-trader service on port $PORT...${NC}"
echo ""

# Load environment
if [ -f ".env" ]; then
  set -a
  source .env
  set +a
fi

# Graceful shutdown
cleanup() {
  echo -e "\n${YELLOW}Shutting down...${NC}"
  exit 0
}
trap cleanup SIGINT SIGTERM

# Keep the Mac from idle-sleeping while the service runs (-s also blocks system sleep on AC).
# Idle sleep skipped the 3:55 PM EOD sweep and left day trades open overnight (Dec 3 2026).
# Lid-close sleep is NOT prevented. -w $$ ties caffeinate to this PID, which exec hands to npm.
if [ -x /usr/bin/caffeinate ]; then
  /usr/bin/caffeinate -i -s -w $$ &
fi

# Start the service (foreground — Ctrl+C to stop)
exec npm start
