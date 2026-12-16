#!/usr/bin/env bash
# Only for a fresh hosted runner. Never install into a maintainer's checkout or prefix.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${HOSTED_RUNNER:-} == github-hosted ]]
[[ $RUNNER_OS == Linux && $GITHUB_WORKSPACE == "$PWD" && ! -e node_modules && ! -L node_modules ]]
umask 077
work=$(mktemp -d "$RUNNER_TEMP/dhakira.XXXXXXXX")
nodebin=$(ls -d "$RUNNER_TOOL_CACHE"/node/22.*/x64/bin | sort -V | tail -1)
export PATH="$nodebin:$PATH" HOME="$work/home" npm_config_cache="$work/cache"
export npm_config_userconfig=/dev/null npm_config_fund=false npm_config_audit=false
export NODE_LLAMA_CPP_SKIP_DOWNLOAD=true NODE_LLAMA_CPP_POSTINSTALL=skip
mkdir "$HOME" "$work/prefix"
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major !== 22 || minor < 16) process.exit(1)'
node --version
npm --version
# The compiler uses the lockfile. Consumer resolution is a separate install of the tarball.
npm ci --ignore-scripts
npm run build
npm pack --ignore-scripts --json --pack-destination "$work" > "$work/pack.json"
archive=$(node -p 'require(process.argv[1])[0].filename' "$work/pack.json")
prefix="$work/prefix"
npm install --global --prefix "$prefix" --ignore-scripts "$work/$archive"
product="$prefix/lib/node_modules/dhakira"
# Build just SQLite with the runner's compiler, npm and Node headers, without
# running dependency lifecycle scripts or fetching a prebuilt binary or models.
gyp="$(npm root -g)/npm/node_modules/node-gyp/bin/node-gyp.js"
(
  cd "$product/node_modules/better-sqlite3"
  node "$gyp" rebuild --release --nodedir="${nodebin%/bin}" -j 2 > "$work/build.log"
)
export NODE_OPTIONS="--require=$PWD/test/helpers/offline-network.cjs"
export DHAKIRA_TEST_NETWORK_DENIAL_LOG="$work/denials"
node .github/checks/installed-save.mjs "$work"
[[ ! -e "$work/denials" ]]
unset NODE_OPTIONS
digest() { find "$work/fixtures" -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum; }
before=$(digest)
npm uninstall --global --prefix "$prefix" --ignore-scripts --offline dhakira
[[ ! -e "$product" && ! -e "$prefix/bin/dhakira" && ! -L "$prefix/bin/dhakira" ]]
[[ $(digest) == "$before" ]]
[[ -z $(find "$work" -name '*.gguf' -print -quit) ]]
echo 'Scoped uninstall preserved the test wallets and client settings.'
