#!/bin/sh
# Usage: scripts/launchd.sh install | uninstall | restart | status
set -e
LABEL=com.bear.wa-listener-agents
SRC="$(cd "$(dirname "$0")/.." && pwd)/launchd/$LABEL.plist"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
case "$1" in
  install)
    cp "$SRC" "$DEST"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$DEST"
    echo "installed; log: ~/Library/Logs/wa-listener-agents.log" ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$DEST"
    echo "removed" ;;
  restart)
    launchctl kickstart -k "$DOMAIN/$LABEL" ;;
  status)
    launchctl print "$DOMAIN/$LABEL" | grep -E "state|pid|last exit" ;;
  *) echo "usage: $0 install|uninstall|restart|status"; exit 1 ;;
esac
