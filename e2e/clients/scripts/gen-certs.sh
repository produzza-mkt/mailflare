#!/bin/sh
# Throwaway CA and one leaf certificate for every host name of the e2e stack. Idempotent: keeps existing files.
set -eu
cd /certs
if [ -s leaf.pem ] && [ -s ca.pem ]; then echo "certs present"; exit 0; fi
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=mfe2e throwaway CA" \
	-keyout ca.key -out ca.pem -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
cat > leaf.ext <<'EOF'
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:e2e.test,DNS:*.e2e.test,DNS:alpha.test,DNS:*.alpha.test,DNS:beta.test,DNS:*.beta.test,DNS:localhost,IP:127.0.0.1
EOF
openssl req -newkey rsa:2048 -nodes -subj "/CN=mail.e2e.test" -keyout leaf.key -out leaf.csr 2>/dev/null
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 30 -extfile leaf.ext -out leaf.pem 2>/dev/null
cat leaf.pem ca.pem > fullchain.pem
# Test-only key: readable by the app's unprivileged user.
chmod 644 leaf.key leaf.pem fullchain.pem ca.pem
rm -f leaf.csr leaf.ext
echo "certs generated"
