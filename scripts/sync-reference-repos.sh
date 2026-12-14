#!/usr/bin/env bash
# Clone or update the read-only reference repos under .repos/, each pinned to one commit.
# Rerunning at the pin changes nothing. Run it with `vp run sync:repos`.
#
# Follows t3code's `scripts/sync-reference-repos.ts` (commit 73c1866). Deviations, each with its
# reason:
# - Repos are pinned to commits rather than resolved from installed package versions: regent reads
#   their source, not a dependency's.
# - `.repos/` is gitignored and each repo keeps its `.git`, where t3code commits the files into
#   its own tree. A clone needs no commits in regent, and `git log` works inside it.
# - t3code's own `.repos/` (its vendored Effect and Alchemy sources, most of its size) is left out
#   with a sparse checkout, and the fetch is blobless, so only checked-out files are downloaded.
#   OpenCode's desktop app and website are left out the same way: they are over half its size, and
#   regent reads it for the terminal.
# - `CLAUDE.md` files and `.claude/` directories are left out too: Claude Code loads them, as
#   instructions and skills, when an agent reads files beside them, and they are the upstream's,
#   not regent's. AGENTS.md files (which a CLAUDE.md may import) stay, for reading.
# - Files are read-only (t3code's are not), so an agent's edit tool fails before it changes a
#   reference file. The next sync also restores any edit.
# - Shell, not Effect: three pinned repos need no CLI flags, version resolution, or typed errors.
#
# Overrides, for tests: REPOS_DIR (default: .repos at the repo root), T3CODE_URL, T3CODE_COMMIT,
# WORKTRUNK_URL, WORKTRUNK_COMMIT, OPENCODE_URL, OPENCODE_COMMIT.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repos_dir="${REPOS_DIR:-$root/.repos}"

# The commit docs/research/t3code-vs-regent.md studied (73c1866). Update both together.
t3code_url="${T3CODE_URL:-https://github.com/pingdotgg/t3code.git}"
t3code_commit="${T3CODE_COMMIT:-73c1866fc8ff6106457c73ac6e3c21d659e33304}"

# The head of Worktrunk's main branch when it was added (2026-12-01). Move it forward freely.
worktrunk_url="${WORKTRUNK_URL:-https://github.com/max-sixty/worktrunk.git}"
worktrunk_commit="${WORKTRUNK_COMMIT:-00913fa6c4f5d61cd2ce577929489514c6728f6b}"

# The commit the OpenCode TUI research studied (2026-12-14). Update both together.
opencode_url="${OPENCODE_URL:-https://github.com/anomalyco/opencode.git}"
opencode_commit="${OPENCODE_COMMIT:-5b98f6f4ca3a928824fd489440b49a688b6d8090}"

# Git without the caller's GIT_* variables, which a hook may set to point at regent's own repo.
while IFS= read -r name; do unset "$name"; done < <(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p')

# Writable files, for git to replace them, and back to read-only afterwards. Directories stay
# writable, so `rm -rf` still removes the clone (with its worktree).
chmod_files() {
  find "$1" -path "$1/.git" -prune -o -type f -exec chmod "$2" {} +
}

sync_repo() {
  local id="$1" url="$2" commit="$3"
  shift 3
  # The rest are sparse-checkout patterns (non-cone), one per argument.
  local dir="$repos_dir/$id"

  if [[ -d "$dir/.git" ]] &&
    [[ "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" == "$commit" ]] &&
    [[ "$(git -C "$dir" sparse-checkout list 2>/dev/null)" == "$(printf '%s\n' "$@")" ]] &&
    [[ -z "$(git -C "$dir" status --porcelain --ignored)" ]]; then
    echo "$id is already at ${commit:0:12}."
    return
  fi

  echo "Syncing $id to ${commit:0:12} (shallow fetch, no history)."
  mkdir -p "$dir"
  if [[ ! -d "$dir/.git" ]]; then
    git -C "$dir" init --quiet
  fi
  chmod_files "$dir" u+w
  git -C "$dir" remote remove origin 2>/dev/null || true
  git -C "$dir" remote add origin "$url"
  # Refresh the index first: chmod changes files' ctime, and sparse-checkout keeps any file whose
  # index entry looks stale.
  git -C "$dir" update-index -q --refresh 2>/dev/null || true
  git -C "$dir" sparse-checkout set --no-cone "$@"
  git -C "$dir" fetch --quiet --depth=1 --filter=blob:none --no-tags origin "$commit"
  git -C "$dir" checkout --quiet --force --detach "$commit"
  git -C "$dir" clean --quiet -ffdx
  chmod_files "$dir" a-w
  echo "$id is at ${commit:0:12}."
}

sync_repo t3code "$t3code_url" "$t3code_commit" "/*" "!/.repos/" "!CLAUDE.md" "!.claude/"
sync_repo worktrunk "$worktrunk_url" "$worktrunk_commit" "/*" "!CLAUDE.md" "!.claude/"
sync_repo opencode "$opencode_url" "$opencode_commit" \
  "/*" "!/packages/desktop/" "!/services/site/" "!CLAUDE.md" "!.claude/"
