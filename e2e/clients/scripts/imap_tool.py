#!/usr/bin/env python3
"""IMAP probes with Python's standard imaplib (an implementation independent of Mailflare). Prints one JSON line."""
import email
import email.utils
import hashlib
import imaplib
import json
import socket
import ssl
import sys
import time

HOST = "mx.e2e.test"


def connect(user, secret, port=993, timeout=60):
    ctx = ssl.create_default_context()
    m = imaplib.IMAP4_SSL(HOST, port, ssl_context=ctx, timeout=timeout)
    m.login(user, secret)
    return m


def quote(name):
    return '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'


def folders(m):
    typ, data = m.list()
    out = []
    for line in data or []:
        s = line.decode() if isinstance(line, bytes) else str(line)
        name = s.rsplit(' "/" ', 1)[-1].strip().strip('"') if ' "/" ' in s else s.split(" ")[-1].strip('"')
        out.append({"raw": s, "name": name})
    return out


def digest_folder(m, folder):
    typ, data = m.select(quote(folder), readonly=True)
    if typ != "OK":
        return {"error": f"select {folder}: {data}"}
    exists = int(data[0])
    result = {}
    if exists == 0:
        return {"exists": 0, "messages": {}}
    # Batches of 10 UIDs: Mailflare refuses one FETCH answer above 128 MB ("NO [LIMIT]"), as RFC 9051 allows.
    typ, found = m.uid("SEARCH", None, "ALL")
    uids = found[0].split()
    data = []
    for i in range(0, len(uids), 10):
        typ, chunk = m.uid("FETCH", b",".join(uids[i:i + 10]).decode(), "(UID FLAGS RFC822.SIZE BODY.PEEK[])")
        if typ != "OK":
            return {"error": f"fetch: {typ} {chunk}"}
        data.extend(chunk)
    for item in data:
        if not isinstance(item, tuple):
            continue
        meta, body = item
        meta = meta.decode(errors="replace")
        msg = email.message_from_bytes(body)
        mid = (msg.get("Message-ID") or "").strip()
        uid = meta.split("UID ")[1].split(" ")[0].rstrip(")") if "UID " in meta else None
        flags = meta.split("FLAGS (")[1].split(")")[0] if "FLAGS (" in meta else ""
        # Digest of the decoded payload parts: independent of header re-wrapping, sensitive to content.
        parts = []
        for part in msg.walk():
            if part.is_multipart():
                continue
            payload = part.get_payload(decode=True) or b""
            if part.get_content_maintype() == "text":
                payload = payload.replace(b"\r\n", b"\n")  # IMAP serves CRLF, Maildir stores LF
            parts.append(hashlib.sha256(payload).hexdigest())
        result[mid or f"uid:{uid}"] = {"uid": uid, "flags": flags, "size": len(body), "parts": parts, "subject": msg.get("Subject")}
    return {"exists": exists, "messages": result}


def cmd_digest(args):
    user, secret, folder = args[0], args[1], args[2] if len(args) > 2 else "INBOX"
    t0 = time.time()
    m = connect(user, secret)
    out = digest_folder(m, folder)
    m.logout()
    out["seconds"] = round(time.time() - t0, 2)
    return out


def cmd_folders(args):
    m = connect(args[0], args[1])
    out = folders(m)
    caps = m.capabilities
    m.logout()
    return {"folders": out, "capabilities": [c.decode() if isinstance(c, bytes) else c for c in caps]}


def cmd_login(args):
    try:
        m = connect(args[0], args[1], timeout=30)
        m.logout()
        return {"ok": True}
    except imaplib.IMAP4.error as e:
        return {"ok": False, "error": str(e)}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}


def cmd_ops(args):
    """Flags, copy/move, expunge, folder create/rename/delete, APPEND to Sent. Returns every server answer."""
    user, secret = args[0], args[1]
    m = connect(user, secret)
    log = {}
    tag = str(int(time.time()))
    log["create"] = m.create(quote(f"E2E-{tag}"))[0]
    log["rename"] = m.rename(quote(f"E2E-{tag}"), quote(f"E2E-{tag}-renamed"))[0]
    log["list_after_rename"] = [f["name"] for f in folders(m) if f["name"].startswith("E2E-")]
    typ, data = m.select("INBOX")
    log["inbox_exists"] = int(data[0])
    typ, data = m.uid("SEARCH", None, "ALL")
    uids = data[0].split()
    first, second = uids[0].decode(), uids[1].decode()
    log["store_seen"] = m.uid("STORE", first, "+FLAGS", "(\\Seen \\Flagged)")[0]
    typ, data = m.uid("FETCH", first, "(FLAGS)")
    log["flags_after_store"] = data[0].decode() if data and data[0] else None
    typ, capdata = m.capability()  # imaplib keeps only the pre-login list
    caps = capdata[0].decode().upper().split()
    log["capabilities_after_login"] = caps
    if "MOVE" in caps:
        typ, data = m._simple_command("UID", "MOVE", second, quote(f"E2E-{tag}-renamed"))
        log["uid_move"] = typ
    else:
        log["uid_move"] = "no MOVE capability"
        log["uid_copy"] = m.uid("COPY", second, quote(f"E2E-{tag}-renamed"))[0]
        m.uid("STORE", second, "+FLAGS", "(\Deleted)")
        m.expunge()
    typ, data = m.select(quote(f"E2E-{tag}-renamed"))
    log["dest_exists_after_move"] = int(data[0])
    # Delete + expunge in the custom folder: Mailflare moves expunged mail to Trash.
    m.store("1", "+FLAGS", "(\\Deleted)")
    log["expunge"] = m.expunge()[0]
    typ, data = m.select(quote(f"E2E-{tag}-renamed"))
    log["dest_exists_after_expunge"] = int(data[0])
    m.select("INBOX")
    # APPEND a message to Sent, as a mail app that keeps its own Sent copy would.
    sent = next((f["name"] for f in folders(m) if "\\Sent" in f["raw"]), "Sent")
    raw = (
        f"From: {user}\r\nTo: someone@sink.example\r\nSubject: e2e append {tag}\r\nMessage-ID: <append-{tag}@e2e.test>\r\n"
        f"Date: {email.utils.formatdate()}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nappended by imaplib\r\n"
    ).encode()
    log["sent_folder"] = sent
    log["append"] = m.append(quote(sent), "(\\Seen)", None, raw)[0]
    typ, data = m.select(quote(sent), readonly=True)
    typ, data = m.search(None, "HEADER", "Message-ID", f"<append-{tag}@e2e.test>")
    log["append_found"] = len(data[0].split())
    log["delete_folder"] = m.delete(quote(f"E2E-{tag}-renamed"))[0]
    log["list_after_delete"] = [f["name"] for f in folders(m) if f["name"].startswith("E2E-")]
    m.logout()
    log["tag"] = tag
    return log


def cmd_idle(args):
    """Opens IDLE on INBOX and waits up to N seconds for an untagged EXISTS. Prints the delay."""
    user, secret, wait = args[0], args[1], float(args[2] if len(args) > 2 else 60)
    m = connect(user, secret)
    m.select("INBOX")
    t = m._new_tag().decode()
    m.send(f"{t} IDLE\r\n".encode())
    first = m.readline()
    t0 = time.time()
    print(json.dumps({"idle_started": first.decode().strip(), "at": t0}), flush=True)
    m.sock.settimeout(wait)
    got = None
    try:
        while time.time() - t0 < wait:
            line = m.readline()
            if not line:
                got = {"closed": True}
                break
            s = line.decode(errors="replace").strip()
            if "EXISTS" in s:
                got = {"line": s, "seconds": round(time.time() - t0, 2), "at": time.time()}
                break
            if s.startswith("* BYE"):
                got = {"bye": s, "seconds": round(time.time() - t0, 2)}
                break
    except (socket.timeout, TimeoutError):
        got = {"timeout": wait}
    except Exception as e:  # noqa: BLE001
        got = {"error": f"{type(e).__name__}: {e}", "seconds": round(time.time() - t0, 2)}
    try:
        m.send(b"DONE\r\n")
        m.logout()
    except Exception:  # noqa: BLE001
        pass
    return got


def cmd_hold(args):
    """Keeps one authenticated session open and issues NOOP every `every` seconds; prints a line per result until closed."""
    user, secret, every, total = args[0], args[1], float(args[2]), float(args[3])
    m = connect(user, secret)
    m.select("INBOX")
    t0 = time.time()
    while time.time() - t0 < total:
        try:
            typ, data = m.noop()
            print(json.dumps({"t": round(time.time() - t0, 1), "at": time.time(), "noop": typ}), flush=True)
        except Exception as e:  # noqa: BLE001
            print(json.dumps({"t": round(time.time() - t0, 1), "at": time.time(), "closed": f"{type(e).__name__}: {e}"}), flush=True)
            return {"closed_after": round(time.time() - t0, 1), "at": time.time()}
        time.sleep(every)
    m.logout()
    return {"closed_after": None}


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    fn = {"digest": cmd_digest, "folders": cmd_folders, "login": cmd_login, "ops": cmd_ops, "idle": cmd_idle, "hold": cmd_hold}[cmd]
    try:
        print(json.dumps(fn(args)))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": f"{type(e).__name__}: {e}"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
