#!/usr/bin/env bash
# Run the test suite in Fedora containers against the pi releases and Node versions
# this extension claims to support. The pi packages come from the installed releases
# (read-only mount); the image supplies Node and the mock server's Python packages.
#
#   tools/verify-matrix.sh
#   PI_VERSIONS="1.8.0" NODE_PKGS="nodejs24" tools/verify-matrix.sh
#
# Defaults: Fedora 45, pi 1.7.0 and 1.8.0, Node 22 and 24.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
IMAGE=${IMAGE:-registry.fedoraproject.org/fedora:45}
PI_HOME=${PI_HOME:-$HOME/.pi/agent/install}
PI_VERSIONS=${PI_VERSIONS:-"1.7.0 1.8.0"}
NODE_PKGS=${NODE_PKGS:-"nodejs22 nodejs24"}

read -r -a versions <<<"$PI_VERSIONS"
read -r -a nodes <<<"$NODE_PKGS"

command -v podman >/dev/null || {
	echo "podman is required" >&2
	exit 1
}

work=""
cleanup() {
	[ -n "$work" ] && rm -rf "$work"
}
trap cleanup EXIT

declare -a results=()
failed=0
for pi in "${versions[@]}"; do
	packages="$PI_HOME/releases/$pi/node_modules"
	if [ ! -d "$packages" ]; then
		echo "pi $pi is not installed in $PI_HOME/releases" >&2
		exit 1
	fi
	for node in "${nodes[@]}"; do
		work=$(mktemp -d)
		tar -C "$ROOT" --exclude=.git --exclude=node_modules --exclude=.loop -cf - . | tar -C "$work" -xf -
		label="pi $pi / $node"
		echo "== $label"
		if podman run --rm --security-opt label=disable \
			-v "$work:/work" -v "$packages:/pi/node_modules:ro" -w /work "$IMAGE" \
			bash -lc "set -euo pipefail
				dnf -y -q install $node python3 python3-aiohttp python3-msgspec >/dev/null 2>&1
				ln -s /pi/node_modules node_modules
				printf 'node %s\n' \"\$(node --version)\"
				node --test tests/*.test.ts" 2>&1 | tail -6; then
			results+=("PASS  $label")
		else
			results+=("FAIL  $label")
			failed=1
		fi
		rm -rf "$work"
		work=""
	done
done

printf '\n%s\n' "${results[@]}"
exit "$failed"
