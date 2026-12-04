#!/usr/bin/env bash
# Points npm, pnpm, Corepack, pip and uv at the registry proxy for the rest of
# the job. Every failure exits non-zero, so the job stops
# before any install and never reaches a public registry.
#
# Reads REGISTRY_PROXY_URL (a bare https origin) and REGISTRY_PROXY_TOKEN, and
# writes RUNNER_TEMP/registry-proxy/npmrc, GITHUB_ENV and the GitHub Packages
# tarball URLs of every pnpm-lock.yaml under GITHUB_WORKSPACE. Prints the client
# identity the proxy answers with, never the origin or the token.
set -euo pipefail

fail() {
  echo "::error title=registry proxy::$1 A fork pull request needs a maintainer to run it from a branch in this repository. CI installs only through the registry proxy and does not fall back to a public registry."
  exit 1
}

url="${REGISTRY_PROXY_URL:-}"
token="${REGISTRY_PROXY_TOKEN:-}"
[[ -n "$url" ]] || fail "The url input is empty: set the repository variable the workflow passes to the proxy's https origin."
[[ -n "$token" ]] || fail "The token input is empty: set the repository secret the workflow passes (on a Dependabot pull request, in the Dependabot secret store too)."
url="${url%/}"
[[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || fail "The url input must be a bare https:// origin, with no path, query or credentials."
[[ "$token" =~ ^[A-Za-z0-9_-]+$ ]] || fail "The token input must be base64url, with no whitespace or shell metacharacters."
echo "::add-mask::$token"

host="${url#https://}"
dir="${RUNNER_TEMP:?RUNNER_TEMP is not set}/registry-proxy"
umask 077
mkdir -p "$dir"

# npm and pnpm send the token to every URL under the registry's host.
printf 'registry=%s/npm/\n//%s/npm/:_authToken=%s\n' "$url" "$host" "$token" >"$dir/npmrc"

status=$(curl --silent --show-error --output "$dir/whoami.json" --write-out '%{http_code}' \
  --max-time 20 --retry 2 --retry-connrefused \
  --header "Authorization: Bearer $token" "$url/npm/-/whoami") || status="unreachable"
case "$status" in
  200) ;;
  401) fail "The proxy refused the token: the repository secret must contain a valid client token." ;;
  *) fail "The proxy answered $status to its token check." ;;
esac
client=$(sed -n 's/.*"username":"\([^"]*\)".*/\1/p' "$dir/whoami.json")

# pnpm pins a GitHub Packages tarball by its absolute download URL, which would
# bypass the proxy. Relative, it resolves against the registry: the proxy, which
# serves those scopes from GitHub Packages. Integrity is unchanged.
relativised=0
while IFS= read -r -d '' lock; do
  n=$(grep -c 'tarball: https://npm\.pkg\.github\.com/download/' "$lock" || true)
  [[ "$n" -gt 0 ]] || continue
  sed -i.orig 's#tarball: https://npm\.pkg\.github\.com/download/#tarball: download/#g' "$lock"
  rm -f "$lock.orig"
  relativised=$((relativised + n))
done < <(find "${GITHUB_WORKSPACE:-.}" -name pnpm-lock.yaml -not -path '*/node_modules/*' -print0)

{
  echo "NPM_CONFIG_USERCONFIG=$dir/npmrc"
  # The environment outranks a committed .npmrc's registry line.
  echo "NPM_CONFIG_REGISTRY=$url/npm/"
  echo "COREPACK_NPM_REGISTRY=$url/npm"
  echo "COREPACK_NPM_TOKEN=$token"
  # pip and uv send index credentials only as HTTP Basic; the proxy reads the password.
  echo "PIP_INDEX_URL=https://ci:$token@$host/pypi/simple/"
  echo "UV_DEFAULT_INDEX=https://ci:$token@$host/pypi/simple/"
} >>"${GITHUB_ENV:?GITHUB_ENV is not set}"

echo "registry proxy: npm, pnpm, Corepack, pip and uv install through the proxy as ${client:-an unnamed client}; $relativised GitHub Packages lockfile entries resolve through it"
