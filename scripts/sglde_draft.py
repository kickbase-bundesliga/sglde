# -*- coding: utf-8 -*-
"""Daten fuer die Draft-Seite (liga/webseite/draft.html).

Quelle der Picks: draft/draft.json (schreibt der Cloudflare Worker, siehe worker/ANLEITUNG.md).
Die Seite holt den Live-Stand selbst vom Worker; hier wird nur ein Stand zum Anzeigen ohne
Worker eingebaut, dazu Manager, Vereinslogos und die Form der Spieler (Ø letzte 5 Spieltage).

Aufruf zum Pruefen: python scripts/sglde_draft.py  -> Zusammenfassung
"""
import datetime
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kickbase import ORDNER, bild_url  # noqa: E402

CONFIG = os.path.join(ORDNER, "config", "sglde.json")
DATEN = os.path.join(ORDNER, "liga", "daten")
DRAFT = os.path.join(ORDNER, "draft", "draft.json")
REITER = [["uebersicht", "Übersicht"], ["draft", "Draft"], ["tabelle", "Tabelle"], ["abgaben", "Abgabeliste"],
          ["bumstabelle", "Bumstabelle"], ["manager", "Manager"], ["transfers", "Transfers"],
          ["aufstellungen", "Aufstellungen"], ["historie", "Historie"], ["regeln", "Regeln"]]


def _lesen(pfad, standard=None):
    if not os.path.exists(pfad):
        return standard
    with open(pfad, encoding="utf-8") as f:
        return json.load(f)


def form(fertige):
    """{pid: [Ø letzte 5 abgeschlossene Spieltage (ohne Einsatz = 0), Punkte gesamt]} aus spieler.json."""
    spieler = _lesen(os.path.join(DATEN, "spieler.json"), {}) or {}
    letzte = [str(s) for s in sorted(fertige)[-5:]]
    aus = {}
    for pid, s in spieler.items():
        pk = s.get("punkte") or {}
        if not letzte:
            continue
        summe = sum((pk.get(st) or {}).get("p") or 0 for st in letzte)
        gesamt = sum((v or {}).get("p") or 0 for k, v in pk.items() if int(k) in fertige)
        aus[pid] = [round(summe / len(letzte)), gesamt]
    return aus


def vereinslogos():
    plan = _lesen(os.path.join(DATEN, "spielplan.json"), {}) or {}
    logos = {}
    for tag in plan.get("it", []):
        for sp in tag.get("it", []):
            for s in ("t1", "t2"):
                k, b = sp.get(s + "sy"), sp.get(s + "im")
                if k and b and k not in logos:
                    logos[k] = bild_url(b)
    return logos


def spielerliste(url):
    """Aktuelle Marktwertliste der KBL-Seite (gleicher Server) - fuer die Anzeige ohne Netz."""
    try:
        import requests
        r = requests.get(url, timeout=20)
        r.raise_for_status()
        return r.json()
    except Exception as e:  # noqa: BLE001
        print("Draft: Spielerliste nicht geladen (%s) - die Seite holt sie selbst." % e)
        return None


def draft_daten(daten, mit_spielerliste=True):
    cfg = _lesen(CONFIG, {})
    e = cfg.get("draft")
    if not e:
        return None
    manager = {u: {"n": m.get("n"), "bild": m.get("bild")} for u, m in (daten.get("manager") or {}).items()}
    fertige = (daten.get("spieltage") or {}).get("fertig") or []
    return {
        "liga": {"name": daten["liga"]["name"], "logo": daten["liga"].get("logo")},
        "manager": manager,
        "einstellungen": e,
        "draft": _lesen(DRAFT, {"picks": [], "pausen": [], "log": []}),
        "form": form(fertige),
        "vereine": vereinslogos(),
        "pool": spielerliste(e.get("spielerliste")) if mit_spielerliste and e.get("spielerliste") else None,
        "reiter": REITER,
        "erstellt": datetime.datetime.utcnow().isoformat() + "Z",
    }


if __name__ == "__main__":
    from sglde_auswerten import auswerten
    d = draft_daten(auswerten(), mit_spielerliste=False)
    e = d["einstellungen"]
    print("Draft:", e["name"], "| Start", e["start"], "| Budget", e["budget"], "| Runden", e["runden"])
    for i, m in enumerate(e["reihenfolge"], 1):
        print("%2d. %s" % (i, (e.get("namen") or {}).get(m) or d["manager"].get(m, {}).get("n") or m))
    print("Picks:", len(d["draft"]["picks"]), "| Form fuer", len(d["form"]), "Spieler")
