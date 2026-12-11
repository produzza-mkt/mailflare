#!/usr/bin/env python3
"""Delivers N deterministic messages (some with large attachments) to a recipient over inbound SMTP (port 25) with
smtplib, and prints the expected per-message part digests as JSON (ground truth for the IMAP comparison)."""
import hashlib
import json
import smtplib
import sys
import time
from email.message import EmailMessage
from email.utils import formatdate

rcpt, count, big, big_mb, tag = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4]), sys.argv[5]
port = int(sys.argv[6]) if len(sys.argv) > 6 else 25
expected = {}
t0 = time.time()
sent = 0
errors = []
conn = None
for i in range(count):
    if conn is None or i % 50 == 0:
        if conn is not None:
            try:
                conn.quit()
            except Exception:  # noqa: BLE001
                pass
        conn = smtplib.SMTP("mx.e2e.test", port, timeout=120)
        conn.ehlo("sender.example")
    msg = EmailMessage()
    mid = f"<seed-{tag}-{i}@sender.example>"
    msg["From"] = f"Sender {i % 7} <sender{i % 7}@sender.example>"
    msg["To"] = rcpt
    msg["Subject"] = f"seed {tag} #{i} " + ("çãõ ünïcødé" if i % 10 == 3 else "")
    msg["Message-ID"] = mid
    msg["Date"] = formatdate(time.time() - (count - i) * 60)
    body = f"Message {i} of {tag}.\n" + ("lorem ipsum dolor sit amet " * (i % 40 + 1)) + "\n"
    msg.set_content(body)
    parts = [hashlib.sha256(body.encode()).hexdigest()]
    if i < big:
        blob = hashlib.sha256(f"{tag}-{i}".encode()).digest() * int(big_mb * 1024 * 1024 / 32)
        msg.add_attachment(blob, maintype="application", subtype="octet-stream", filename=f"big-{i}.bin")
        parts.append(hashlib.sha256(blob).hexdigest())
    elif i % 25 == 0:
        small = f"small attachment {i}".encode() * 100
        msg.add_attachment(small, maintype="application", subtype="pdf", filename=f"doc-{i}.pdf")
        parts.append(hashlib.sha256(small).hexdigest())
    try:
        conn.send_message(msg, from_addr=f"sender{i % 7}@sender.example", to_addrs=[rcpt])
        sent += 1
        expected[mid] = parts
    except Exception as e:  # noqa: BLE001
        errors.append(f"{i}: {type(e).__name__}: {e}"[:300])
        conn = None
try:
    conn.quit()
except Exception:  # noqa: BLE001
    pass
print(json.dumps({"sent": sent, "errors": errors[:20], "seconds": round(time.time() - t0, 1), "expected": expected}))
