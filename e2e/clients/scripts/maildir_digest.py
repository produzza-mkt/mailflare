#!/usr/bin/env python3
"""Digests every message of a Maildir tree (as written by mbsync or OfflineIMAP): per folder, Message-ID -> part
digests and Maildir flags. Prints JSON."""
import email
import hashlib
import json
import os
import sys

root = sys.argv[1]
out = {}
for folder, dirs, files in os.walk(root):
    if os.path.basename(folder) not in ("cur", "new"):
        continue
    name = os.path.relpath(os.path.dirname(folder), root)
    box = out.setdefault(name, {})
    for f in files:
        path = os.path.join(folder, f)
        with open(path, "rb") as fh:
            raw = fh.read()
        msg = email.message_from_bytes(raw)
        mid = (msg.get("Message-ID") or "").strip() or f"file:{f}"
        parts = []
        for part in msg.walk():
            if part.is_multipart():
                continue
            payload = part.get_payload(decode=True) or b""
            if part.get_content_maintype() == "text":
                payload = payload.replace(b"\r\n", b"\n")  # IMAP serves CRLF, Maildir stores LF
            parts.append(hashlib.sha256(payload).hexdigest())
        flags = f.split(":2,")[1] if ":2," in f else ""
        box[mid] = {"parts": parts, "flags": flags, "size": len(raw)}
print(json.dumps({"folders": {k: len(v) for k, v in out.items()}, "messages": out}))
