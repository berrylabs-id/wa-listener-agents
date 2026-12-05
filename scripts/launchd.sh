#!/bin/sh
# Usage: scripts/launchd.sh install | uninstall | restart | status
set -e
LABEL=local.wa-listener-agents
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEMPLATE="$ROOT/launchd/wa-listener-agents.plist.template"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
case "$1" in
  install)
    NODE="$(command -v node)"
    [ -n "$NODE" ] || { echo "node not found in PATH"; exit 1; }
    # Claude Code reads its login and skills from here; launchd does not inherit the shell's env.
    CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
    sed -e "s|__LABEL__|$LABEL|g" -e "s|__NODE__|$NODE|g" -e "s|__ROOT__|$ROOT|g" \
        -e "s|__HOME__|$HOME|g" -e "s|__CLAUDE_CONFIG_DIR__|$CONFIG_DIR|g" "$TEMPLATE" > "$DEST"
    plutil -lint "$DEST" >/dev/null
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$DEST"
    echo "installed $LABEL (claude config: $CONFIG_DIR); log: ~/Library/Logs/wa-listener-agents.log" ;;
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
