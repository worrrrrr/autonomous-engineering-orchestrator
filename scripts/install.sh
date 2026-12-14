#!/usr/bin/env sh
# Install AEO (Autonomous Engineering Orchestrator) for the current user on POSIX.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/worrrrrr/autonomous-engineering-orchestrator/main/scripts/install.sh | sh
#   ./scripts/install.sh [vX.Y.Z]
#
# Installs to ~/.aeo/app, writes the launcher ~/.aeo/bin/aeo and prints PATH
# instructions. Requires Node.js >= 26, curl and unzip. No npm install needed.
set -eu

REPO="worrrrrr/autonomous-engineering-orchestrator"
VERSION="${1:-latest}"
AEO_HOME="${AEO_HOME:-$HOME/.aeo}"
APP_DIR="$AEO_HOME/app"
BIN_DIR="$AEO_HOME/bin"

step() {
  printf '[aeo-install] %s\n' "$1"
}

fail() {
  printf '[aeo-install] error: %s\n' "$1" >&2
  exit 1
}

# 1. Verify Node.js >= 26.
if ! command -v node >/dev/null 2>&1; then
  fail 'Node.js >= 26 is required, but "node" was not found on PATH. Install Node.js 26+ from https://nodejs.org and re-run.'
fi
NODE_VERSION_RAW="$(node --version 2>/dev/null || true)"
NODE_MAJOR="$(printf '%s' "$NODE_VERSION_RAW" | sed -n 's/^v\([0-9][0-9]*\)\..*/\1/p')"
if [ -z "$NODE_MAJOR" ]; then
  fail "could not parse Node.js version '$NODE_VERSION_RAW'. Node.js >= 26 is required."
fi
if [ "$NODE_MAJOR" -lt 26 ]; then
  fail "Node.js >= 26 is required (found $NODE_VERSION_RAW). Install Node.js 26+ from https://nodejs.org and re-run."
fi
step "found Node.js $NODE_VERSION_RAW"

# 2. Check download tools.
if ! command -v curl >/dev/null 2>&1; then
  fail 'curl is required to download the release archive.'
fi
if ! command -v unzip >/dev/null 2>&1; then
  fail 'unzip is required to extract the release archive.'
fi

# 3. Resolve version.
if [ "$VERSION" = "latest" ] || [ -z "$VERSION" ]; then
  step 'resolving latest release from GitHub...'
  VERSION="$(curl -fsSL -H 'User-Agent: aeo-installer' -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$REPO/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ -z "$VERSION" ]; then
    fail "could not determine the latest release for $REPO; pass a version explicitly (e.g. $0 v0.1.0)."
  fi
else
  case "$VERSION" in
    v*) ;;
    *) VERSION="v$VERSION" ;;
  esac
fi

URL="https://github.com/$REPO/releases/download/$VERSION/aeo-orchestrator-$VERSION.zip"
step "downloading $URL"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aeo-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT HUP INT TERM

ZIP_PATH="$TMP_DIR/aeo-orchestrator-$VERSION.zip"
curl -fsSL -o "$ZIP_PATH" "$URL" || fail "download failed: $URL"

# 4. Replace the previous app directory and extract.
if [ -d "$APP_DIR" ]; then
  step "removing previous install at $APP_DIR"
  rm -rf "$APP_DIR"
fi
mkdir -p "$APP_DIR" "$BIN_DIR"
unzip -q "$ZIP_PATH" -d "$APP_DIR" || fail "failed to extract $ZIP_PATH"

if [ ! -f "$APP_DIR/src/cli.ts" ]; then
  fail "release archive did not contain src/cli.ts (expected at $APP_DIR/src/cli.ts)."
fi

# 5. Write the launcher with the absolute path to the installed CLI.
cat > "$BIN_DIR/aeo" <<EOF
#!/usr/bin/env sh
exec node "$APP_DIR/src/cli.ts" "\$@"
EOF
chmod +x "$BIN_DIR/aeo"
step "installed launcher $BIN_DIR/aeo"

# 6. PATH notice.
case ":$PATH:" in
  *":$BIN_DIR:"*)
    step "$BIN_DIR is already on PATH"
    ;;
  *)
    step "$BIN_DIR is not on PATH yet. Add it to your shell profile, for example:"
    printf '\n  export PATH="%s:$PATH"\n\n' "$BIN_DIR"
    ;;
esac

step "AEO $VERSION installed to $APP_DIR"
printf '\nDone! Try:\n  aeo version\n  aeo serve\n\n'
printf 'If aeo is not on PATH yet, run: "%s" version\n' "$BIN_DIR/aeo"
