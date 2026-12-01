#!/usr/bin/env bash
set -euo pipefail

repository="$(cd "$(dirname "$0")/../.." && pwd)"
workflow="$repository/.github/workflows/publish.yml"
directory="$(mktemp -d)"
trap 'rm -rf "$directory"' EXIT

# Execute the workflow's release step verbatim, including its writes to a local Git remote.
awk '
  /^        id: release$/ { release_step = 1 }
  release_step && /^        run: \|$/ { script = 1; next }
  script && /^          / { print substr($0, 11); next }
  script && !NF { print; next }
  script { exit }
' "$workflow" > "$directory/prepare.sh"
test -s "$directory/prepare.sh"

git init -q --bare --initial-branch=main "$directory/origin.git"
git init -q --initial-branch=main "$directory/checkout"
cd "$directory/checkout"
git config user.name 'Release fixture'
git config user.email 'fixture@example.invalid'
git config core.hooksPath /dev/null
git remote add origin "$directory/origin.git"
printf '%s\n' '{"name":"release-fixture","version":"1.0.1"}' > package.json
mkdir scripts
cp "$repository/scripts/release-version.mjs" scripts/
git add .
git commit -qm 'Explicit release version'
git push -q origin main
TESTED_SHA="$(git rev-parse HEAD)"
export TESTED_SHA
git checkout --detach -q "$TESTED_SHA"

mkdir "$directory/bin"
cat > "$directory/bin/npm" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  view)
    case "$3" in
      version) cat "$FIXTURE_REGISTRY" ;;
      versions)
        jq -n --arg version "$(cat "$FIXTURE_REGISTRY")" --rawfile published "$FIXTURE_PUBLISHED" \
          '[$version] + ($published | split("\n") | map(select(length > 0)))'
        ;;
      *) exit 1 ;;
    esac
    ;;
  publish)
    node -p "require('./package.json').version" | tee "$FIXTURE_REGISTRY" >> "$FIXTURE_PUBLISHED"
    ;;
  *) exec "$FIXTURE_NPM" "$@" ;;
esac
SH
chmod +x "$directory/bin/npm"
export FIXTURE_NPM="$(command -v npm)"
export PATH="$directory/bin:$PATH"
export FIXTURE_REGISTRY="$directory/registry"
export FIXTURE_PUBLISHED="$directory/published"
export GITHUB_OUTPUT="$directory/output"
printf '%s\n' '1.0.0' > "$FIXTURE_REGISTRY"
: > "$FIXTURE_PUBLISHED"

: > "$GITHUB_OUTPUT"
bash "$directory/prepare.sh"
test "$(cat "$GITHUB_OUTPUT")" = 'version=1.0.1'
npm publish
test "$(git rev-list -n 1 v1.0.1)" = "$TESTED_SHA"
refs_after_first_publish="$(git ls-remote origin)"

: > "$GITHUB_OUTPUT"
bash "$directory/prepare.sh"
if [[ -s "$GITHUB_OUTPUT" ]]; then
  echo 'Replay emitted a release version instead of skipping publish.' >&2
  exit 1
fi
test "$(git ls-remote origin)" = "$refs_after_first_publish"
test "$(cat "$FIXTURE_PUBLISHED")" = '1.0.1'

# The version still exists even if npm's latest tag points at another version.
printf '%s\n' '1.0.0' > "$FIXTURE_REGISTRY"
bash "$directory/prepare.sh"
test ! -s "$GITHUB_OUTPUT"
test "$(git ls-remote origin)" = "$refs_after_first_publish"
printf '%s\n' '1.0.1' > "$FIXTURE_REGISTRY"

# A new commit with that same package version still prepares a patch.
git commit --allow-empty -qm 'New change after release'
git push -q origin HEAD:main
TESTED_SHA="$(git rev-parse HEAD)"
: > "$GITHUB_OUTPUT"
bash "$directory/prepare.sh"
test "$(cat "$GITHUB_OUTPUT")" = 'version=1.0.2'
test "$(git rev-parse 'v1.0.2^{}^')" = "$TESTED_SHA"

# Every publisher must depend on preparation emitting a version.
awk '
  /^  [[:alnum:]-]+:$/ { job_guard = 0 }
  /^      - / { step_guard = 0 }
  /^        if: steps\.release\.outputs\.version != / { step_guard = 1 }
  /^    if: needs\.publish\.outputs\.version != / { job_guard = 1 }
  /run: npm publish/ || /gh release create/ {
    if (!step_guard && !job_guard) {
      print "Unguarded publisher: " $0 > "/dev/stderr"
      exit 1
    }
  }
' "$workflow"
