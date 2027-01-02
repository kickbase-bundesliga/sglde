# SGLDE-Draft – Einrichtung (einmalig, ca. 10 Minuten)

Die Draft-Seite (`https://kickbase-bundesliga.github.io/sglde/draft.html`) zeigt Board, Clock und
freie Spieler. Damit dort gepickt werden kann, braucht es einen kleinen **Cloudflare Worker**
(kostenlos). Er prüft PIN und Regeln und speichert jeden Pick als `draft/draft.json` im Repo.

## 1. GitHub-Token anlegen
1. github.com → oben rechts Profilbild → **Settings** → ganz unten **Developer settings** →
   **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Name: `sglde-draft`, Ablauf: z. B. 90 Tage (muss über das Draft-Ende reichen).
3. **Resource owner:** `kickbase-bundesliga` · **Repository access:** *Only select repositories* → `sglde`.
4. **Permissions → Repository permissions → Contents: Read and write** (sonst nichts).
5. **Generate token** und den Token kopieren (wird nur einmal angezeigt).
   Falls die Organisation Tokens erst freigeben muss: unter *Organization → Settings →
   Personal access tokens* den Antrag bestätigen.

## 2. Worker anlegen
1. dash.cloudflare.com → kostenloses Konto anlegen bzw. anmelden.
2. **Workers & Pages** → **Create** → **Create Worker** (bzw. *Start with Hello World*) → Name `sglde-draft` → **Deploy**.
3. **Edit code** → den kompletten Inhalt löschen und den Inhalt von `worker/worker_fertig.js`
   einfügen → **Deploy**.
4. Zurück zum Worker → **Settings** → **Variables and Secrets** → **Add**:
   - Typ *Secret*, Name `GITHUB_TOKEN`, Wert = Token aus Schritt 1
   - Typ *Secret*, Name `PINS`, Wert = kompletter Inhalt von `draft_pins_secret.json`
   → **Deploy**.
5. Die Worker-Adresse kopieren (hier `https://sglde-draft.stefan-poetukat.workers.dev`).
   Test im Browser: `<Adresse>/stand` muss JSON anzeigen.

## 2b. Merkliste (optional)
Cloudflare → Storage & Databases → KV → Namespace `sglde-merkliste` anlegen. Worker → Settings → Bindings → Add → KV namespace, Variable `MERK`, Namespace `sglde-merkliste` → Deploy. Ohne Binding bleibt die Merkliste nur im Browser.

## 3. Seite freischalten
In `config/sglde.json` bei `"draft"` → `"worker_url"` die Adresse eintragen (ohne `/` am Ende),
committen und pushen (oder Claude Bescheid geben). Die Seite wird automatisch neu gebaut.

## PINs
- `draft_pins.txt` = Liste zum Verteilen (jeder Manager bekommt nur seinen PIN, z. B. per Discord-DM).
  Nie ins Repo – ist per `.gitignore` gesperrt.
- Admin-PINs (Poeti, Wave, Mirco, Roth, Baumann): können für jeden Manager picken (wenn er dran ist oder verpasst hat),
  Picks löschen, die Clock pausieren und manuelle Spieler mit Kickbase-Spielern verknüpfen.
- PIN verloren: `python scripts/draft_pins.py --neu <manager-id>` → neuen Inhalt von
  `config/draft_pins_secret.json` als Secret `PINS` in Cloudflare ersetzen.

## Bedienung während des Drafts
- Start, Budget, Reihenfolge usw. stehen in `config/sglde.json` → `draft`. Änderungen wirken sofort
  (der Worker liest die Config bei jedem Pick).
- **Reihenfolge nicht mehr ändern, sobald gepickt wurde** – die Picks hängen an den Pick-Nummern.
- Clock: 3 h je Pick, läuft nur 8–22 Uhr. Abgelaufen → der Nächste ist dran, der Verpasser darf
  jederzeit nachpicken (er füllt immer seinen frühesten offenen Pick).
- Admin-Pause: stoppt die Uhr für alle, bis „Weiter“ gedrückt wird.
- Draft komplett zurücksetzen: `draft/draft.json` auf `{"picks": [], "pausen": [], "log": []}` setzen.

## Technik
- `scripts/draft_logik.js` – Regeln (Snake, Clock, Vereinsgrenze, Budget); steckt in Seite und Worker.
- `worker/draft_worker.js` – Worker-Quelle; `python scripts/worker_bauen.py` erzeugt `worker/worker_fertig.js`.
  Nach jeder Änderung an Logik oder Worker neu bauen und in Cloudflare neu einfügen.
- MW-Update: Picks ab 22:04 Uhr (Config `mw_update`) bekommen den alten MW als vorläufig (`mw_vorlaeufig`, `mw_soll`). Sobald die KBL-Tagesliste `marktwerte/bundesliga/<mw_soll>.csv` existiert, trägt der Worker beim nächsten Seitenabruf den neuen MW ein (Log „System“, `mw_alt`). Admin-Knopf „MW nachtragen“ stößt das sofort an.
- Marktwerte: Liste der KBL-Seite (`/data/marktwerte/bundesliga.json`, täglich ca. 1 Uhr). Der Wert
  wird beim Pick festgeschrieben. Manuelle Spieler: 0 €, zählen nicht zur Vereinsgrenze.
