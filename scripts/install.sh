#!/usr/bin/env bash
# One-shot installer for autofactory: checks prerequisites, installs the npm package, configures the first
# project and starts the factory.
#
#   bash install.sh                                   # asks what it needs
#   bash install.sh --repo acme/shop --test "npm test" --yes
#   curl -fsSL <url-of-this-file> | bash -s -- --repo acme/shop
#
# Every flag also reads an environment variable (AUTOFACTORY_REPO, AUTOFACTORY_TOKEN, ...); see --help.
set -euo pipefail

PACKAGE="autofactory"
NODE_MAJOR_MIN=22

# ---- options -------------------------------------------------------------------------------------------------
VERSION="${AUTOFACTORY_VERSION:-latest}"
REPO="${AUTOFACTORY_REPO:-}"
TOKEN="${AUTOFACTORY_TOKEN:-${GITHUB_TOKEN:-}}"
LABEL="${AUTOFACTORY_LABEL:-}"
BRANCH="${AUTOFACTORY_BRANCH:-}"
TEST_CMD="${AUTOFACTORY_TEST:-}"
PORT="${AUTOFACTORY_PORT:-}"
DATABASE_URL_OPT="${AUTOFACTORY_DATABASE_URL:-}"
JEV_KEY="${AUTOFACTORY_JEV_KEY:-}"
HOME_DIR="${FACTORY_HOME:-}"
YES="${AUTOFACTORY_YES:-0}"
START=1
BACKGROUND=0
OPEN=1
INSTALL_CLAUDE="${AUTOFACTORY_INSTALL_CLAUDE:-ask}"

usage() {
  cat <<'EOF'
Install, configure and start autofactory (https://www.npmjs.com/package/autofactory).

Usage: install.sh [options]

  --repo <owner/repo>      GitHub repository to work on             (AUTOFACTORY_REPO)
  --token <token>          GitHub token; default: your `gh auth token` (AUTOFACTORY_TOKEN or GITHUB_TOKEN)
  --label <name>           Trigger label, default factory            (AUTOFACTORY_LABEL)
  --branch <name>          Default branch, default main              (AUTOFACTORY_BRANCH)
  --test <command>         Test command run on every change          (AUTOFACTORY_TEST)
  --port <n>               Console port, default 7300                (AUTOFACTORY_PORT)
  --database-url <url>     Use this Postgres instead of the built-in one (AUTOFACTORY_DATABASE_URL)
  --jev-key <key>          Jev API key (optional)                    (AUTOFACTORY_JEV_KEY)
  --home <dir>             Settings and data folder, default ~/.factory (FACTORY_HOME)
  --version <v>            Package version, default latest           (AUTOFACTORY_VERSION)
  --yes                    No questions; use flags, environment and defaults (AUTOFACTORY_YES=1)
  --install-claude         Install Claude Code with npm if it is missing, without asking
  --no-start               Install and configure only
  --background             Start in the background; logs in <home>/logs
  --no-open                Do not open the browser
  -h, --help               This help

Without --repo, the project is set up in the browser (the setup wizard opens on first start).
EOF
}

need_value() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) need_value "$@"; REPO="$2"; shift 2 ;;
    --token) need_value "$@"; TOKEN="$2"; shift 2 ;;
    --label) need_value "$@"; LABEL="$2"; shift 2 ;;
    --branch) need_value "$@"; BRANCH="$2"; shift 2 ;;
    --test) need_value "$@"; TEST_CMD="$2"; shift 2 ;;
    --port) need_value "$@"; PORT="$2"; shift 2 ;;
    --database-url) need_value "$@"; DATABASE_URL_OPT="$2"; shift 2 ;;
    --jev-key) need_value "$@"; JEV_KEY="$2"; shift 2 ;;
    --home) need_value "$@"; HOME_DIR="$2"; shift 2 ;;
    --version) need_value "$@"; VERSION="$2"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --install-claude) INSTALL_CLAUDE=yes; shift ;;
    --no-start) START=0; shift ;;
    --background) BACKGROUND=1; shift ;;
    --no-open) OPEN=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; printf '\nUnknown option: %s\n' "$1" >&2; exit 2 ;;
  esac
done

# ---- output and prompts --------------------------------------------------------------------------------------
if [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; then
  B=$'\033[1m'; D=$'\033[2m'; R=$'\033[31m'; G=$'\033[32m'; Y=$'\033[33m'; N=$'\033[0m'
else
  B=''; D=''; R=''; G=''; Y=''; N=''
fi
step() { printf '%s==>%s %s\n' "$B" "$N" "$*" >&2; }
ok() { printf '  %sok%s    %s\n' "$G" "$N" "$*" >&2; }
warn() { printf '  %swarn%s  %s\n' "$Y" "$N" "$*" >&2; }
die() { printf '%serror:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

# Questions go to the terminal even under `curl | bash`, where stdin is the script itself.
TTY=0
if [ "$YES" != 1 ] && { : </dev/tty; } 2>/dev/null; then TTY=1; fi
ask() { # ask <prompt> <default> -> answer on stdout
  local answer=''
  if [ "$TTY" = 1 ]; then
    printf '%s%s%s%s ' "$B" "$1" "$N" "${2:+ ${D}[$2]${N}}" >/dev/tty
    IFS= read -r answer </dev/tty || true
  fi
  printf '%s' "${answer:-$2}"
}
ask_secret() {
  local answer=''
  if [ "$TTY" = 1 ]; then
    printf '%s%s%s ' "$B" "$1" "$N" >/dev/tty
    IFS= read -rs answer </dev/tty || true
    printf '\n' >/dev/tty
  fi
  printf '%s' "$answer"
}
yes_no() { # yes_no <prompt> <y|n>
  local a; a="$(ask "$1 [y/n]" "$2")"
  case "$a" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# ---- 1. prerequisites ----------------------------------------------------------------------------------------
step "Checking this machine"
have() { command -v "$1" >/dev/null 2>&1; }

have node || die "Node.js ${NODE_MAJOR_MIN}+ is required: https://nodejs.org (or: nvm install ${NODE_MAJOR_MIN})"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge "$NODE_MAJOR_MIN" ] ||
  die "Node.js ${NODE_MAJOR_MIN}+ is required; this is $(node -v). Upgrade: https://nodejs.org (or: nvm install ${NODE_MAJOR_MIN})"
ok "Node.js $(node -v)"
have npm || die "npm is required (it ships with Node.js)"
have git || die "git is required: https://git-scm.com/downloads"
ok "git $(git --version | awk '{print $3}')"

if have gh; then
  ok "GitHub CLI $(gh --version | head -1 | awk '{print $3}')"
else
  warn "GitHub CLI (gh) not found: the factory talks to GitHub through it. Install: https://cli.github.com"
fi

if have claude; then
  ok "Claude Code $(claude --version 2>/dev/null | head -1)"
elif have codex; then
  ok "Codex $(codex --version 2>/dev/null | head -1)"
else
  if [ "$INSTALL_CLAUDE" = yes ] || { [ "$INSTALL_CLAUDE" = ask ] && yes_no "No agent CLI found. Install Claude Code with npm now?" y; }; then
    npm install -g @anthropic-ai/claude-code >&2 || die "Could not install Claude Code; see https://docs.claude.com/en/docs/claude-code"
    ok "Claude Code installed; run \`claude\` once to sign in before the first task"
  else
    warn "No agent CLI (claude or codex): work waits until one is installed and signed in"
  fi
fi

if [ "$(id -u)" = 0 ] && [ -z "$DATABASE_URL_OPT" ] && [ -z "${FACTORY_DATABASE_URL:-}" ]; then
  die "The built-in Postgres does not run as root. Run as a normal user, or pass --database-url postgres://..."
fi

# ---- 2. install ----------------------------------------------------------------------------------------------
step "Installing ${PACKAGE}@${VERSION}"
prefix="$(npm prefix -g)"
if mkdir -p "$prefix/lib/node_modules" 2>/dev/null && [ -w "$prefix/lib/node_modules" ]; then
  npm install -g --no-audit --no-fund "${PACKAGE}@${VERSION}" >&2
  FACTORY="$prefix/bin/factory"
else
  # The global folder needs root: install into the user's own prefix instead of using sudo.
  user_prefix="$HOME/.autofactory/npm"
  warn "$prefix is not writable; installing into $user_prefix"
  npm install -g --prefix "$user_prefix" --no-audit --no-fund "${PACKAGE}@${VERSION}" >&2
  FACTORY="$user_prefix/bin/factory"
  case ":$PATH:" in
    *":$user_prefix/bin:"*) ;;
    *) warn "Add it to your PATH to run \`factory\` later: export PATH=\"$user_prefix/bin:\$PATH\"" ;;
  esac
fi
[ -x "$FACTORY" ] || die "the factory command was not installed at $FACTORY"
ok "factory $("$FACTORY" version)"

# ---- 3. configure --------------------------------------------------------------------------------------------
step "Configuring"
common=()
[ -n "$HOME_DIR" ] && common+=(--home "$HOME_DIR")

if [ -z "$REPO" ] && [ "$TTY" = 1 ]; then
  REPO="$(ask "GitHub repository for the factory to work on (owner/repo; Enter to set it up in the browser):" "")"
fi
if [ -n "$REPO" ]; then
  [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "--repo must be owner/repo, got \"$REPO\""
  if [ -z "$TOKEN" ] && have gh && gh auth token >/dev/null 2>&1; then
    login="$(gh api user --jq .login 2>/dev/null || true)"
    if [ "$TTY" = 0 ] || yes_no "Use your GitHub CLI login${login:+ ($login)} for $REPO?" y; then
      TOKEN="$(gh auth token)"
    fi
  fi
  if [ -z "$TOKEN" ] && [ "$TTY" = 1 ]; then
    TOKEN="$(ask_secret "GitHub token (fine-grained: Issues, Pull requests, Contents read/write on $REPO):")"
  fi
  [ -n "$TOKEN" ] || warn "No GitHub token: connect GitHub in the console (Settings) after the first start"
  [ -z "$LABEL" ] && LABEL="$(ask "Trigger label:" factory)"
  [ -z "$BRANCH" ] && BRANCH="$(ask "Default branch:" main)"
  [ -z "$TEST_CMD" ] && [ "$TTY" = 1 ] && TEST_CMD="$(ask "Test command run on every change (optional):" "")"
fi

init=(init --yes ${common[@]+"${common[@]}"})
[ -n "$DATABASE_URL_OPT" ] && init+=(--database-url "$DATABASE_URL_OPT")
[ -n "$PORT" ] && init+=(--port "$PORT")
[ -n "$JEV_KEY" ] && init+=(--jev-key "$JEV_KEY")
if [ -n "$REPO" ]; then
  init+=(--repo "$REPO" --label "${LABEL:-factory}" --branch "${BRANCH:-main}")
  [ -n "$TEST_CMD" ] && init+=(--test "$TEST_CMD")
fi
if [ -n "$TOKEN" ]; then
  # init does not get the token (see below), so its "No GitHub token" warning does not apply.
  "$FACTORY" "${init[@]}" </dev/null 2>&1 | grep -v '^No GitHub token' >&2 || true
  [ -f "${HOME_DIR:-${FACTORY_HOME:-$HOME/.factory}}/factory.env" ] || die "factory init failed"
else
  "$FACTORY" "${init[@]}" </dev/null
fi

# The token goes into factory.env (mode 0600) here rather than on a command line, where `ps` would show it.
# `init --yes` falls back to `gh auth token` by itself; this keeps exactly the choice made above.
if [ -n "$REPO" ]; then
  env_file="${HOME_DIR:-${FACTORY_HOME:-$HOME/.factory}}/factory.env"
  tmp="$(mktemp)"
  grep -v '^FACTORY_GITHUB_TOKEN=' "$env_file" >"$tmp" || true
  [ -n "$TOKEN" ] && printf 'FACTORY_GITHUB_TOKEN=%s\n' "$TOKEN" >>"$tmp"
  cat "$tmp" >"$env_file"
  rm -f "$tmp"
  chmod 600 "$env_file"
fi

"$FACTORY" doctor ${common[@]+"${common[@]}"} || warn "Some checks failed (above); the factory still starts"

# ---- 4. start ------------------------------------------------------------------------------------------------
start=(start ${common[@]+"${common[@]}"})
[ "$OPEN" = 0 ] && start+=(--no-open)
if [ "$START" = 0 ]; then
  step "Installed and configured. Start it with: $FACTORY ${start[*]}"
  exit 0
fi
if [ "$BACKGROUND" = 1 ]; then
  home="${HOME_DIR:-${FACTORY_HOME:-$HOME/.factory}}"
  mkdir -p "$home/logs"
  nohup "$FACTORY" "${start[@]}" --no-open --log-format json >"$home/logs/stdout.log" 2>"$home/logs/start.log" </dev/null &
  pid=$!
  echo "$pid" >"$home/factory.pid"
  for _ in $(seq 1 120); do
    grep -q 'Press Ctrl+C' "$home/logs/start.log" 2>/dev/null && break
    kill -0 "$pid" 2>/dev/null || { cat "$home/logs/start.log" >&2; die "the factory stopped during startup"; }
    sleep 1
  done
  cat "$home/logs/start.log" >&2
  step "Running in the background (pid $pid). Stop: kill -INT \$(cat $home/factory.pid)   Logs: $FACTORY logs -f ${common[*]+${common[*]}}"
  exit 0
fi
step "Starting (Ctrl+C stops it)"
exec "$FACTORY" "${start[@]}"
