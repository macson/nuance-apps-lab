#!/usr/bin/env bash
# Linux: ./start.sh runs the call program here, asking for what it needs.
#        ./start.sh background  keeps it running as your own service, also after a restart.
#        ./start.sh stop        stops that service.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
umask 077
unit=mira-call.service

if [ "${1:-}" = stop ]; then
  systemctl --user disable --now "$unit"
  exit
fi

if ! cmp -s requirements.txt .venv/installed.txt; then
  echo "Setting up. This happens once."
  if command -v uv >/dev/null; then
    uv venv -q --clear .venv && uv pip install -q --python .venv/bin/python -r requirements.txt
  else
    python3 -m venv --clear .venv && .venv/bin/python -m pip install -q -r requirements.txt
  fi
  cp requirements.txt .venv/installed.txt
fi

if [ "${1:-}" != background ]; then
  if systemctl --user is-active -q "$unit" 2>/dev/null; then
    echo "It is already running in the background. Stop that first: ./start.sh stop"
    exit 1
  fi
  exec .venv/bin/python start.py
fi

if [ ! -f mira.session ]; then
  echo "Sign in first: run ./start.sh, and press Ctrl+C once it says READY."
  exit 1
fi
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/"$unit" <<UNIT
[Unit]
Description=Mira answers Telegram calls

[Service]
WorkingDirectory=$PWD
ExecStart=$PWD/.venv/bin/python start.py
Environment=BACKGROUND=1 PYTHONUNBUFFERED=1
Restart=always
RestartSec=30
RestartPreventExitStatus=2
TimeoutStopSec=20
MemoryMax=1G

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
echo "Running in the background. See it with: tail -f $PWD/log.txt"
