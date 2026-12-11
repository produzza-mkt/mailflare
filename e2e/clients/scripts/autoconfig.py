#!/usr/bin/env python3
"""Thunderbird-style account discovery, done the way Thunderbird does it: fetch
https://autoconfig.<domain>/mail/config-v1.1.xml?emailaddress=<address>, parse the XML, then log in to every advertised
server with the advertised socket type (IMAP with imaplib, SMTP with smtplib). Prints one JSON line."""
import imaplib
import json
import smtplib
import ssl
import sys
import urllib.request
import xml.etree.ElementTree as ET

user, secret = sys.argv[1], sys.argv[2]
domain = user.split("@", 1)[1]
url = f"https://autoconfig.{domain}/mail/config-v1.1.xml?emailaddress={user}"
ctx = ssl.create_default_context()
out = {"url": url, "servers": []}
with urllib.request.urlopen(url, context=ctx, timeout=30) as response:
    out["status"] = response.status
    out["contentType"] = response.headers.get("Content-Type")
    root = ET.fromstring(response.read())
provider = root.find("emailProvider")
out["domain"] = provider.findtext("domain")
for node in list(provider.findall("incomingServer")) + list(provider.findall("outgoingServer")):
    entry = {k: node.findtext(k) for k in ("hostname", "port", "socketType", "authentication", "username")}
    entry["type"] = node.get("type")
    username = entry["username"].replace("%EMAILADDRESS%", user)
    host, port = entry["hostname"], int(entry["port"])
    try:
        if entry["type"] == "imap":
            if entry["socketType"] == "SSL":
                m = imaplib.IMAP4_SSL(host, port, ssl_context=ctx, timeout=30)
            else:
                m = imaplib.IMAP4(host, port, timeout=30)
                m.starttls(ssl_context=ctx)
            typ, _ = m.login(username, secret)
            entry["login"] = typ
            m.logout()
        else:
            if entry["socketType"] == "SSL":
                s = smtplib.SMTP_SSL(host, port, context=ctx, timeout=30)
            else:
                s = smtplib.SMTP(host, port, timeout=30)
                s.starttls(context=ctx)
            code, _ = s.login(username, secret)
            entry["login"] = str(code)
            s.quit()
    except Exception as error:  # noqa: BLE001 - reported, not raised
        entry["error"] = f"{type(error).__name__}: {error}"[:200]
    out["servers"].append(entry)
print(json.dumps(out))
