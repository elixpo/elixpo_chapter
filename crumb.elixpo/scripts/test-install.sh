#!/bin/sh

set -eu

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fixture=$(mktemp -d "${TMPDIR:-/tmp}/crumb installer-test.XXXXXX")
trap 'rm -rf "$fixture"' EXIT HUP INT TERM

printf '#!/bin/sh\necho crumb-installer-fixture\n' > "$fixture/crumb"
chmod 0755 "$fixture/crumb"
tar -czf "$fixture/crumb-linux-x86_64.tar.gz" -C "$fixture" crumb
(
  cd "$fixture"
  sha256sum crumb-linux-x86_64.tar.gz > crumb-linux-x86_64.tar.gz.sha256
)

download_path=$(printf '%s\n' "$fixture" | sed 's/%/%25/g; s/ /%20/g; s/#/%23/g; s/?/%3F/g')
message=$(
  cd "$fixture"
  CRUMB_DOWNLOAD_BASE="file://$download_path" \
  CRUMB_INSTALL_DIR="./Crumb bin" \
  CRUMB_SKIP_DEPS=1 \
    sh "$repository_root/install.sh"
)
launch=$(printf '%s\n' "$message" | sed -n 's/^  Start Crumb:  //p')
output=$(cd "$fixture" && sh -c "$launch")
[ "$output" = "crumb-installer-fixture" ] || {
  echo "installer smoke test produced unexpected output: $output" >&2
  exit 1
}

echo "installer smoke test passed"
