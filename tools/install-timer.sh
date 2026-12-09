#!/usr/bin/env bash
# Install a systemd timer that runs tools/yearly.sh at 03:00 on 3 January each year (and at the next
# boot if the machine was off then). Run once, as the user who owns this folder; uses sudo.
#   tools/install-timer.sh           install and start the timer
#   tools/install-timer.sh --remove  remove it
set -euo pipefail
dir=$(cd "$(dirname "$0")/.." && pwd)
name=roads-then-now-yearly
if [[ "${1:-}" == "--remove" ]]; then
  sudo systemctl disable --now "$name.timer" || true
  sudo rm -f "/etc/systemd/system/$name.service" "/etc/systemd/system/$name.timer"
  sudo systemctl daemon-reload
  echo "removed $name.timer"; exit 0
fi
sudo tee "/etc/systemd/system/$name.service" >/dev/null <<UNIT
[Unit]
Description=Roads Then & Now: yearly map update
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
User=$(id -un)
Group=$(id -gn)
Environment=HOME=$HOME
WorkingDirectory=$dir
ExecStart=$dir/tools/yearly.sh
TimeoutStartSec=1d
Nice=10
UNIT
sudo tee "/etc/systemd/system/$name.timer" >/dev/null <<UNIT
[Unit]
Description=Roads Then & Now: yearly map update, 3 January

[Timer]
OnCalendar=*-01-03 03:00:00
Persistent=true
RandomizedDelaySec=30m

[Install]
WantedBy=timers.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now "$name.timer"
systemctl list-timers "$name.timer" --no-pager
