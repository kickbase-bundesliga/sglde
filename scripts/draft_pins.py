# -*- coding: utf-8 -*-
"""Erzeugt Draft-PINs fuer alle Manager und Admins.

Aufruf: python scripts/draft_pins.py [Admin1 Admin2 ...]
  -> config/draft_pins.txt   Liste zum Verteilen (Manager: PIN) - NICHT hochladen (.gitignore)
  -> config/draft_pins_secret.json   Inhalt fuer das Worker-Secret PINS (nur Hashes)

Einzelnen PIN neu: python scripts/draft_pins.py --neu <manager-id>  (aendert nur diesen Eintrag)
"""
import hashlib
import json
import os
import secrets
import sys

ORDNER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ZEICHEN = "23456789abcdefghjkmnpqrstuvwxyz"  # ohne 0/o/1/l/i


def neuer_pin():
    return "".join(secrets.choice(ZEICHEN) for _ in range(6))


def hash_pin(pin):
    return hashlib.sha256(("sglde-draft:" + pin).encode("utf-8")).hexdigest()


def main():
    with open(os.path.join(ORDNER, "config", "sglde.json"), encoding="utf-8") as f:
        e = json.load(f)["draft"]
    with open(os.path.join(ORDNER, "liga", "daten", "liga.json"), encoding="utf-8") as f:
        mgr = json.load(f)["manager"]
    namen = {u: m["n"] for u, m in mgr.items()}
    namen.update(e.get("namen") or {})
    txt = os.path.join(ORDNER, "config", "draft_pins.txt")
    sec = os.path.join(ORDNER, "config", "draft_pins_secret.json")
    alt = {"manager": {}, "admin": {}}
    klar = {}
    if "--neu" in sys.argv and os.path.exists(sec):
        alt = json.load(open(sec, encoding="utf-8"))
        ziel = sys.argv[sys.argv.index("--neu") + 1]
        klar[ziel] = neuer_pin()
        alt["manager"][ziel] = hash_pin(klar[ziel])
    else:
        admins = [a for a in sys.argv[1:] if not a.startswith("-")] or ["Poeti"]
        for u in e["reihenfolge"]:
            klar[u] = neuer_pin()
            alt["manager"][u] = hash_pin(klar[u])
        for a in admins:
            klar["ADMIN " + a] = neuer_pin()
            alt["admin"][a] = hash_pin(klar["ADMIN " + a])
    with open(sec, "w", encoding="utf-8") as f:
        json.dump(alt, f, separators=(",", ":"))
    modus = "a" if "--neu" in sys.argv else "w"
    with open(txt, modus, encoding="utf-8") as f:
        for k, pin in klar.items():
            f.write("%-24s %s\n" % (namen.get(k, k), pin))
    print("PIN-Liste:", txt)
    print("Secret PINS (Inhalt komplett in Cloudflare einfuegen):", sec)


if __name__ == "__main__":
    main()
