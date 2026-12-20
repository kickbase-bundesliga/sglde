# -*- coding: utf-8 -*-
"""Baut worker/worker_fertig.js = worker/draft_worker.js + scripts/draft_logik.js.
Diese fertige Datei kommt in den Cloudflare Worker (Editor: alles ersetzen, Deploy).

Aufruf: python scripts/worker_bauen.py
"""
import os

ORDNER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    with open(os.path.join(ORDNER, "scripts", "draft_logik.js"), encoding="utf-8") as f:
        logik = f.read().replace('if (typeof module !== "undefined") module.exports = DraftLogik;', "")
    with open(os.path.join(ORDNER, "worker", "draft_worker.js"), encoding="utf-8") as f:
        worker = f.read()
    kopf = "// AUTOMATISCH ERZEUGT von scripts/worker_bauen.py - nicht von Hand aendern.\n"
    ziel = os.path.join(ORDNER, "worker", "worker_fertig.js")
    with open(ziel, "w", encoding="utf-8", newline="\n") as f:
        f.write(kopf + worker.replace("/*__LOGIK__*/", logik, 1))
    print("Fertig:", ziel)


if __name__ == "__main__":
    main()
