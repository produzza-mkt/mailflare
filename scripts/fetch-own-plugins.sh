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
app-imap v1.2.1 d07af9199248942a3ef8e5653e4fc00403b855a3
app-import-api v1.0.1 8c0d7d3b8f91eaf71b8a8d3354e8e25c51ff908b
app-authentik v1.0.0 8bfab02f6269242f2d9725220f2fdd2e48327c15
app-drive v1.0.3-p2 93c9f82dac2b935e1aa9e33af79f02e188c2e2ff
app-email v1.0.4-p2 e5cc6d51c60a0b47512c42329c560bda3fbdfdb4
email-unified-inbox v1.0.0-p1 f672997df88523cd1f4f2b057d636b3712d3ae3a
LISTA
