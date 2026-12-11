# Independent client implementations used by the e2e harness. Nothing here is Mailflare code.
#   IMAP:        mbsync (isync), OfflineIMAP 3, Python imaplib
#   Submission:  msmtp, swaks, Python smtplib
#   CalDAV:      Python caldav library, vdirsyncer
#   Web/OIDC:    headless Chromium driven by playwright-core
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
	ca-certificates openssl curl libnet-ssleay-perl libio-socket-ssl-perl libauthen-sasl-perl isync offlineimap3 msmtp swaks python3 python3-caldav python3-requests \
	vdirsyncer chromium fonts-dejavu-core procps \
	&& rm -rf /var/lib/apt/lists/*
WORKDIR /e2e
RUN npm init -y >/dev/null && npm install --no-audit --no-fund playwright-core@1.57.0 >/dev/null
ENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
	CHROMIUM_PATH=/usr/bin/chromium
COPY scripts/ /e2e/scripts/
# Trust the run's throwaway CA (from the certs volume) and stay up for `docker compose exec`.
CMD ["sh", "-c", "cp /certs/ca.pem /usr/local/share/ca-certificates/mfe2e.crt && update-ca-certificates >/dev/null 2>&1; exec sleep infinity"]
