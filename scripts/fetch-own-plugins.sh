#!/bin/sh
# Produzza: baixa os nossos plugins antes do fetch-plugins.mjs, que só conhece os do upstream.
# A pasta fica com .git, e por isso o fetch-plugins.mjs a mantém como está. O commit é conferido: uma tag movida para o build.
set -eu
mkdir -p packages
while read -r id tag commit; do
	[ -n "$id" ] || continue
	git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "https://github.com/produzza-mkt/plugin-$id.git" "packages/plugin-$id"
	got=$(git -C "packages/plugin-$id" rev-parse HEAD)
	[ "$got" = "$commit" ] || { echo "plugin-$id $tag está em $got, esperado $commit" >&2; exit 1; }
	echo "plugin-$id $tag $commit"
done <<LISTA
app-imap v1.0.0 2a7c51aa2f96c628825919b048593e3bf0b284a5
app-import-api v1.0.0 128b49811bf912bd8128588fccf947f16073fd97
app-authentik v1.0.0 8bfab02f6269242f2d9725220f2fdd2e48327c15
app-drive v1.0.3-p1 c58040da9068c66d00d442187eac096e1cf7f656
LISTA
