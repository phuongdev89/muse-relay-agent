#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SKILL_NAME="muse-desk"
SKILL_SRC="$REPO_ROOT/skills/$SKILL_NAME"

if [[ ! -f "$SKILL_SRC/SKILL.md" ]]; then
  echo "[sync-skills] Source skill not found: $SKILL_SRC" >&2
  exit 1
fi

resolve_first_existing_dir() {
  local candidate
  for candidate in "$@"; do
    if [[ -d "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

copy_skill_to() {
  local dest_base="$1"
  local dest_dir="$dest_base/$SKILL_NAME"

  mkdir -p "$dest_base"
  if command -v rsync >/dev/null 2>&1; then
    mkdir -p "$dest_dir"
    rsync -a --delete "$SKILL_SRC/" "$dest_dir/"
  else
    rm -rf "$dest_dir"
    cp -R "$SKILL_SRC" "$dest_dir"
  fi
}

sync_project() {
  local label="$1"
  shift

  local project_dir
  if ! project_dir="$(resolve_first_existing_dir "$@")"; then
    echo "[sync-skills] Skip ($label not found)"
    return 0
  fi

  copy_skill_to "$project_dir/.agents/skills"
  echo "[sync-skills] Installed $SKILL_NAME -> $project_dir/.agents/skills/$SKILL_NAME"

  if [[ -d "$project_dir/.claude" ]]; then
    copy_skill_to "$project_dir/.claude/skills"
    echo "[sync-skills] Installed $SKILL_NAME -> $project_dir/.claude/skills/$SKILL_NAME"
  fi
}

sync_project "D:/Affiliate" "/mnt/d/Affiliate" "/d/Affiliate" "D:/Affiliate"
sync_project "/mnt/gdrive" "/mnt/gdrive"
