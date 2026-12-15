#!/usr/bin/env sh
# Start the printer driver on Linux / macOS. Installs its dependencies the first time.
# Frees the driver port first if another process is holding it.
cd "$(dirname "$0")" || exit 1

# Port order: --port flag, then DRIVER_PORT in the shell, then DRIVER_PORT in printer/.env, then 9123.
ENV_PORT=""
[ -f .env ] && ENV_PORT=$(sed -n 's/^[[:space:]]*DRIVER_PORT[[:space:]]*=[[:space:]]*//p' .env | tail -n 1 | tr -d '"\r[:space:]')
PORT="${DRIVER_PORT:-${ENV_PORT:-9123}}"
prev=""
for arg in "$@"; do
  [ "$prev" = "--port" ] && PORT="$arg"
  prev="$arg"
done
case "$PORT" in
  ''|*[!0-9]*) echo "DRIVER_PORT must be a number (got '$PORT')."; exit 1 ;;
esac

# PIDs listening on the port, one per line (empty if the port is free).
port_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null
  elif command -v fuser >/dev/null 2>&1; then
    fuser "$PORT"/tcp 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$'
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnp "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u
  fi
}

release_port() {
  pids=$(port_pids)
  [ -z "$pids" ] && return 0
  echo "Port $PORT is in use by PID(s): $(echo $pids). Releasing it..."
  kill $pids 2>/dev/null
  sleep 1
  pids=$(port_pids)
  if [ -n "$pids" ]; then
    kill -9 $pids 2>/dev/null
    sleep 1
  fi
  if [ -n "$(port_pids)" ]; then
    echo "Could not free port $PORT. Stop the program using it and try again."
    exit 1
  fi
  echo "Port $PORT is free."
}

release_port

command -v node >/dev/null 2>&1 || { echo "Node.js 18+ is required: https://nodejs.org"; exit 1; }
[ -d node_modules/bonjour-service ] && [ -d node_modules/socket.io-client ] || npm install --no-audit --no-fund || exit 1
exec node connect-driver.js "$@"
