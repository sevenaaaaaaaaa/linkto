#!/bin/bash
# Shared by scripts/daily-release.sh and scripts/release.sh (source it after `log` exists; needs REPO_ROOT).
#
# Loads built-in OAuth credentials for distribution builds from packaging/oauth.env (gitignored):
#   LINKTO_BUILTIN_MS_CLIENT_ID          Microsoft public client id (device-code flow, no secret)
#   LINKTO_BUILTIN_GOOGLE_CLIENT_ID      Google OAuth client id (optional)
#   LINKTO_BUILTIN_GOOGLE_CLIENT_SECRET  Google OAuth client secret (optional)
# electron.vite.config.ts bakes these into the main-process bundle at build time, so packaged apps
# can offer one-click account authorization without users registering their own Azure/Google app.
# Values must never be committed: only the .env file holds them (see packaging/oauth.env.example).
#
# Result: exports the LINKTO_BUILTIN_* variables when the file exists, and OAUTH_ENV_DESC
# ("built-in MS/Google OAuth: loaded" / "not configured (users configure their own)") for logging.

OAUTH_ENV_DESC="built-in OAuth: not configured (users configure their own)"
_oauth_env_file="${REPO_ROOT}/packaging/oauth.env"
if [ -f "$_oauth_env_file" ]; then
  # shellcheck disable=SC1090
  set -a; . "$_oauth_env_file"; set +a
  if [ -n "${LINKTO_BUILTIN_MS_CLIENT_ID:-}" ] || [ -n "${LINKTO_BUILTIN_GOOGLE_CLIENT_ID:-}" ]; then
    OAUTH_ENV_DESC="built-in OAuth: loaded from packaging/oauth.env"
  else
    OAUTH_ENV_DESC="built-in OAuth: packaging/oauth.env exists but has no LINKTO_BUILTIN_* values"
  fi
fi
unset _oauth_env_file
