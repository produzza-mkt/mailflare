#!/bin/sh
# Produzza: baixa os nossos plugins (repositórios privados) antes do fetch-plugins.mjs, que só conhece os do upstream.
# A pasta fica com .git, e por isso o fetch-plugins.mjs a mantém como está. O commit é conferido: uma tag movida para o build.
# Token em /run/secrets/github_token (segredo de build): vai só no cabeçalho do git, nunca na imagem nem na URL.
set -eu
[ -s /run/secrets/github_token ] || { echo "falta o segredo de build github_token" >&2; exit 1; }
auth=$(printf 'x-access-token:%s' "$(tr -d '\r\n' < /run/secrets/github_token)" | base64 -w0)
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="Authorization: Basic $auth"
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
LISTA
