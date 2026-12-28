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
app-imap v1.2.0 1e4c749440dcf2626ff2aadae9048d8c5cd9938e
app-import-api v1.0.0 128b49811bf912bd8128588fccf947f16073fd97
app-authentik v1.0.0 8bfab02f6269242f2d9725220f2fdd2e48327c15
app-drive v1.0.3-p1 c58040da9068c66d00d442187eac096e1cf7f656
app-email v1.0.4-p2 e5cc6d51c60a0b47512c42329c560bda3fbdfdb4
email-unified-inbox v1.0.0-p1 f672997df88523cd1f4f2b057d636b3712d3ae3a
LISTA
