#!/usr/bin/env bash
# Started as root by the Update button: update.sh USER FOLDER
# Gets the newest MyAI as that user, then runs its installer.
set -uo pipefail
main() {
  local who=$1 src=$2 home flags=() state=/var/lib/myai-update
  home=$(getent passwd "$who" | cut -d: -f6)
  mkdir -p "$state"
  exec >"$state/log" 2>&1 </dev/null
  say() { printf '{"state":"%s","at":%s,"why":"%s"}\n' "$1" "$(date +%s)" "${2:-}" >"$state/state.new" && mv "$state/state.new" "$state/state.json"; }
  say running
  cd "$src" || { say failed "The MyAI folder is gone."; exit 1; }
  if ! runuser -u "$who" -- env HOME="$home" GIT_TERMINAL_PROMPT=0 git pull --ff-only; then
    say failed "The new version could not be downloaded, so nothing was changed. Files in the MyAI folder may have been edited."
    exit 1
  fi
  # Leave sleep the way it is.
  [[ "$(systemctl is-enabled sleep.target 2>/dev/null)" == masked ]] || flags+=(--allow-sleep)
  if bash install.sh "--for=$who" "${flags[@]}"; then say "done"; else say failed "The installer stopped."; exit 1; fi
}
main "$@"
exit
