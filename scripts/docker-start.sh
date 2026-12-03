#!/bin/sh
# SPDX-FileCopyrightText: syuilo and misskey-project
# SPDX-License-Identifier: AGPL-3.0-only

set -e

case "$#:${1-}" in
	0:|1:--migrate) ;;
	*)
		printf 'Usage: %s [--migrate]\n' "$0" >&2
		exit 2
		;;
esac

CDPATH= cd -- "$(dirname -- "$0")/../packages/backend"
node ./scripts/compile_config.js

if [ "$#" -eq 1 ]; then
	./node_modules/.bin/typeorm migration:run -d ormconfig.js
fi

# Split MK_NODE_ARGS into flags without expanding filename patterns.
set -f
exec node ${MK_NODE_ARGS:-} ./built/entry.js
