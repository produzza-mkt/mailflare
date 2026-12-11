#!/usr/bin/env python3
"""CalDAV with the python `caldav` library; protocol probes with `requests`. Prints one JSON line."""
import json
import sys
import time
import uuid

import caldav
import requests

BASE = "https://mail.e2e.test/dav/"


def roundtrip(user, key):
    client = caldav.DAVClient(url=BASE, username=user, password=key)
    principal = client.principal()
    cals = principal.calendars()
    out = {"calendars": [str(c.url) for c in cals]}
    cal = cals[0]
    uid = f"e2e-{uuid.uuid4()}@clients"
    ics = "\r\n".join([
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//e2e//python-caldav//EN", "BEGIN:VEVENT", f"UID:{uid}",
        "DTSTAMP:20261211T090000Z", "DTSTART:20261222T100000Z", "DTEND:20261222T110000Z", "SUMMARY:e2e caldav event",
        "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU", "END:VEVENT", "END:VCALENDAR", "",
    ])
    ev = cal.save_event(ics)
    out["created"] = str(ev.url)
    events = cal.events()
    out["events"] = len(events)
    found = [e for e in events if uid in e.data]
    out["read_back"] = bool(found)
    out["rrule_kept"] = bool(found) and "INTERVAL=2" in found[0].data
    out["uid"] = uid
    # sync-token support (RFC 6578)
    try:
        objs = cal.objects_by_sync_token(load_objects=False)
        out["sync_token"] = bool(objs.sync_token)
    except Exception as e:  # noqa: BLE001
        out["sync_token"] = f"{type(e).__name__}: {e}"[:200]
    out["summaries"] = sorted({(e.vobject_instance.vevent.summary.value if hasattr(e.vobject_instance.vevent, "summary") else "") for e in events})[:20]
    return out


def probe(user, key):
    """PROPFIND on the DAV root with the given app password: status code only."""
    r = requests.request("PROPFIND", BASE, auth=(user, key), headers={"Depth": "0"}, timeout=30)
    return {"status": r.status_code}


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    try:
        print(json.dumps({"roundtrip": roundtrip, "probe": probe}[cmd](*args)))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": f"{type(e).__name__}: {e}"[:800]}))
        sys.exit(1)


if __name__ == "__main__":
    main()
