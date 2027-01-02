// AUTOMATISCH ERZEUGT von scripts/worker_bauen.py - nicht von Hand aendern.
/* SGLDE-Draft – Cloudflare Worker
 *
 * Nimmt Picks von der Webseite entgegen, prueft PIN + Regeln und speichert sie als
 * draft/draft.json im GitHub-Repo kickbase-bundesliga/sglde.
 *
 * NICHT diese Datei in Cloudflare einfuegen, sondern worker/worker_fertig.js
 * (wird von scripts/worker_bauen.py erzeugt und enthaelt die Draft-Logik).
 *
 * Secrets im Worker (Cloudflare -> Worker -> Settings -> Variables and Secrets):
 *   GITHUB_TOKEN  Fine-grained Token, nur Repo kickbase-bundesliga/sglde, "Contents: Read and write"
 *   PINS          JSON aus scripts/draft_pins.py: {"manager": {"<id>": "<hash>"}, "admin": {"<name>": "<hash>"}}
 * KV-Binding (Settings -> Bindings -> KV namespace):
 *   MERK          private Merklisten der Manager (optional; ohne Binding bleibt die Merkliste lokal im Browser)
 *
 * Endpunkte:
 *   GET  /stand                       -> {einstellungen, draft, jetzt}
 *   POST /anmelden {m, pin}           -> {ok, admin}
 *   POST /pick {m, pin, pid | manuell:{name, verein, pos}}
 *   POST /admin {pin, aktion: loeschen|pause|weiter|verknuepfen|mw|aussetzen {m, grund}|aussetzen_weg {nr}, ...}
 *   POST /merkliste {m, pin [, liste]}  -> private Merkliste laden / speichern (KV-Binding MERK)
 */
/* SGLDE-Draft: gemeinsame Logik fuer Webseite (draft.html) und Cloudflare Worker.
 * Wird in beide Dateien eingebaut (scripts/sglde_webseite.py bzw. scripts/worker_bauen.py) –
 * nur hier aendern.
 *
 * Regeln:
 *  - Snake-Draft: Runde 1 in der Reihenfolge, Runde 2 rueckwaerts, ...
 *  - Clock: je Pick `clock_stunden` Stunden, die Uhr laeuft nur von `clock_von` bis `clock_bis` Uhr
 *    (deutsche Zeit) und nicht waehrend einer Admin-Pause.
 *  - Laeuft die Zeit ab, ist der Naechste dran. Wer seine Zeit verpasst hat, darf jederzeit
 *    nachpicken (er fuellt immer seinen fruehesten offenen Pick).
 *  - Pick fertig -> der naechste Pick startet sofort; ein Nachpick setzt die laufende Uhr nicht zurueck.
 *  - Max. `max_je_verein` Spieler je Verein; manuell eingetragene Spieler zaehlen nicht mit
 *    und kosten 0 Euro.
 */
var DraftLogik = (function () {
  "use strict";
  var MIN = 60000, STD = 3600000;

  // ---------------------------------------------------------------- deutsche Zeit
  var _fmt = null;
  function teile(ms) {
    if (!_fmt) _fmt = new Intl.DateTimeFormat("en-GB", {timeZone: "Europe/Berlin", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"});
    var t = {};
    _fmt.formatToParts(new Date(ms)).forEach(function (p) { if (p.type !== "literal") t[p.type] = +p.value; });
    if (t.hour === 24) t.hour = 0;
    return t;
  }
  function versatz(ms) { // Minuten, um die Berlin vor UTC liegt
    var t = teile(ms);
    return Math.round((Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second) - Math.floor(ms / 1000) * 1000) / MIN);
  }
  function berlin(j, mo, d, h) { // deutsche Ortszeit -> UTC-Millisekunden
    var g = Date.UTC(j, mo - 1, d, h, 0, 0);
    var ms = g - versatz(g) * MIN;
    return g - versatz(ms) * MIN;
  }

  // ---------------------------------------------------------------- laufende Uhr
  // Zeitfenster, in denen die Clock laeuft: taeglich von..bis (deutsche Zeit) minus Pausen.
  function pausenListe(pausen) {
    return (pausen || []).map(function (p) {
      return [Date.parse(p.von), p.bis ? Date.parse(p.bis) : Infinity];
    }).sort(function (a, b) { return a[0] - b[0]; });
  }
  function tagesfenster(ms, e) { // [anfang, ende] des Clock-Fensters am Berliner Tag von ms
    var t = teile(ms);
    return [berlin(t.year, t.month, t.day, e.clock_von), berlin(t.year, t.month, t.day, e.clock_bis)];
  }
  function naechsterTag(ms) { var t = teile(ms); return berlin(t.year, t.month, t.day, 12) + 24 * STD; }

  // Laufzeit-Abschnitte ab ms: liefert [anfang, ende] des naechsten laufenden Stuecks (anfang >= ms).
  function naechstesStueck(ms, e, pz) {
    for (var schutz = 0; schutz < 4000; schutz++) {
      var f = tagesfenster(ms, e);
      var a = Math.max(ms, f[0]), b = f[1];
      if (a >= b) { ms = tagesfenster(naechsterTag(ms), e)[0]; continue; }
      var verschoben = false;
      for (var i = 0; i < pz.length; i++) {
        var p = pz[i];
        if (p[1] <= a || p[0] >= b) continue;
        if (p[0] <= a) { // Pause laeuft schon
          if (p[1] === Infinity) return null;
          ms = p[1]; verschoben = true; break;
        }
        b = Math.min(b, p[0]); // Pause beginnt spaeter in diesem Fenster
      }
      if (verschoben) continue;
      return [a, b];
    }
    return null;
  }
  function plusLaufzeit(start, dauer, e, pz) { // Zeitpunkt, an dem `dauer` ms Laufzeit ab start vorbei sind
    var ms = start, rest = dauer;
    for (var schutz = 0; schutz < 4000; schutz++) {
      var s = naechstesStueck(ms, e, pz);
      if (!s) return Infinity; // offene Pause: Uhr steht
      if (s[1] - s[0] >= rest) return s[0] + rest;
      rest -= s[1] - s[0]; ms = s[1];
    }
    return Infinity;
  }
  function laufzeit(von, bis, e, pz) { // gelaufene Clock-Zeit zwischen von und bis
    var ms = von, summe = 0;
    for (var schutz = 0; schutz < 4000 && ms < bis; schutz++) {
      var s = naechstesStueck(ms, e, pz);
      if (!s || s[0] >= bis) break;
      summe += Math.min(s[1], bis) - s[0]; ms = s[1];
    }
    return summe;
  }
  function uhrLaeuft(ms, e, pz) { var s = naechstesStueck(ms, e, pz); return !!s && s[0] <= ms; }

  // ---------------------------------------------------------------- Picks
  function slots(e) { // [{nr, runde, platz, m}]
    var r = e.reihenfolge, n = r.length, aus = [];
    for (var runde = 1; runde <= e.runden; runde++) {
      for (var i = 0; i < n; i++) {
        var idx = (e.snake !== false && runde % 2 === 0) ? n - 1 - i : i;
        aus.push({nr: aus.length + 1, runde: runde, platz: i + 1, m: r[idx]});
      }
    }
    return aus;
  }

  /* Stand des Drafts zum Zeitpunkt jetzt (ms).
   * e = Einstellungen (config.draft inkl. reihenfolge), d = draft.json {picks, pausen}
   * Ergebnis: {slots:[{nr,runde,platz,m,start,frist,pick,verpasst}], aktuell, naechste, verpasst, fertig, laeuft} */
  function stand(e, d, jetzt) {
    var pz = pausenListe(d.pausen), dauer = (e.clock_stunden || 3) * STD;
    var picks = {}, aus = {};
    (d.picks || []).forEach(function (p) { picks[p.nr] = p; });
    // Admin-Strafe "aussetzen": der Pick gilt ab diesem Zeitpunkt als verpasst (der Naechste ist sofort dran,
    // der Ausgesetzte darf spaeter nachpicken wie bei abgelaufener Zeit)
    (d.aussetzen || []).forEach(function (a) { aus[a.nr] = a; });
    var liste = slots(e), start = Date.parse(e.start), aktuell = null;
    for (var k = 0; k < liste.length; k++) {
      var s = liste[k];
      s.pick = picks[s.nr] || null;
      if (start === null) { s.start = null; continue; }
      s.start = start;
      s.frist = plusLaufzeit(start, dauer, e, pz);
      if (aus[s.nr]) { s.ausgesetzt = aus[s.nr]; s.frist = Math.min(s.frist, Math.max(start, Date.parse(aus[s.nr].zeit))); }
      var pzeit = s.pick ? Date.parse(s.pick.zeit) : null;
      if (s.pick && pzeit < s.frist) { start = Math.max(pzeit, s.start); }
      else if (s.frist <= jetzt) { start = s.frist; s.verpasst = true; }
      else { // laeuft noch, keiner gepickt
        if (s.start <= jetzt && !aktuell) aktuell = s;
        start = null;
      }
    }
    var verpasst = liste.filter(function (s) { return s.verpasst && !s.pick; });
    var offen = liste.filter(function (s) { return !s.pick; });
    var naechste = [];
    if (aktuell) {
      for (var j = aktuell.nr; j < liste.length && naechste.length < 3; j++) if (!liste[j].pick) naechste.push(liste[j]);
    } else if (!offen.length) {
      // fertig
    } else {
      var erst = offen.filter(function (s) { return s.start != null && !s.verpasst; })[0];
      if (erst) naechste.push(erst);
    }
    return {slots: liste, aktuell: aktuell, naechste: naechste, verpasst: verpasst, fertig: !offen.length,
      gestartet: jetzt >= Date.parse(e.start), laeuft: uhrLaeuft(jetzt, e, pz),
      rest: aktuell ? laufzeit(jetzt, aktuell.frist, e, pz) : null,
      pausiert: pz.some(function (p) { return p[0] <= jetzt && jetzt < p[1]; })};
  }

  /* Sperre nach "aussetzen": erst nachpicken, wenn sperre_picks weitere Picks anderer Manager gemacht sind
   * und/oder sperre_bis erreicht ist. Liefert null (frei) oder {picks: Rest, bis: ms}. */
  function sperre(a, d, jetzt) {
    if (!a) return null;
    var seit = Date.parse(a.zeit), rest = 0, bis = null;
    if (a.sperre_picks) {
      var n = (d.picks || []).filter(function (p) { return p.m !== a.m && Date.parse(p.zeit) > seit; }).length;
      rest = Math.max(0, a.sperre_picks - n);
    }
    if (a.sperre_bis && jetzt < Date.parse(a.sperre_bis)) bis = Date.parse(a.sperre_bis);
    return rest || bis ? {picks: rest, bis: bis} : null;
  }

  // Slots, die Manager m jetzt picken darf (verpasste + seiner, falls er dran ist), frueheste zuerst.
  // Ausgesetzte Picks erst nach Ablauf der Sperre.
  function offeneSlots(st, m, jetzt, d) {
    return st.slots.filter(function (s) {
      if (s.m !== m || s.pick || s.start == null || s.start > jetzt || !(s.verpasst || s === st.aktuell)) return false;
      return !(s.ausgesetzt && d && sperre(s.ausgesetzt, d, jetzt));
    });
  }

  /* Wie viel Marktwert Manager m beim naechsten Pick hoechstens noch holen darf.
   * budget_hart: Budget darf nicht ueberschritten werden.
   * minus_quote (z. B. 0.33): ins Minus darf man bis quote * Budget gehen (Kaderwert im Plus max. = Budget,
   *   davon 33 % zusaetzlich) -> Kaderwert (Summe der Pick-MW) <= budget * (1 + quote), bei 160 Mio. = 212,8 Mio.
   *   Ohne beides: unbegrenzt. */
  function grenze(e) {
    if (e.budget_hart) return e.budget;
    if (e.minus_quote != null) return Math.floor(e.budget * (1 + e.minus_quote));
    return Infinity;
  }
  function spielraum(e, d, m) { return grenze(e) - ausgaben(d, m); }
  /* Welche Marktwertliste (Datum der KBL-Tagesliste) fuer einen Pick zum Zeitpunkt ms gilt.
   * Kickbase aktualisiert die MW um 22 Uhr, sichtbar ca. 22:04. Die KBL-Tagesliste vom Datum S
   * (abgerufen nach Mitternacht) enthaelt die MW, die ab (S-1) 22:04 gelten.
   * -> Pick vor 22:04: Liste vom selben Tag, ab 22:04: Liste vom naechsten Tag. */
  function mwStand(ms, e) {
    var g = String((e && e.mw_update) || "22:04").split(":"), grenzeMin = (+g[0]) * 60 + (+g[1] || 0);
    var t = teile(ms), d = new Date(Date.UTC(t.year, t.month - 1, t.day));
    if (t.hour * 60 + t.minute >= grenzeMin) d = new Date(d.getTime() + 24 * STD);
    return d.toISOString().slice(0, 10);
  }
  function kader(d, m) { return (d.picks || []).filter(function (p) { return p.m === m; }); }
  function ausgaben(d, m) { return kader(d, m).reduce(function (a, p) { return a + (p.manuell ? 0 : (p.mw || 0)); }, 0); }
  function vereinsZahl(d, m, verein) {
    return kader(d, m).filter(function (p) { return !p.manuell && p.verein === verein; }).length;
  }
  function normName(s) {
    return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  }
  function vergeben(d, pick) {
    return (d.picks || []).some(function (p) {
      if (pick.pid && p.pid) return String(p.pid) === String(pick.pid);
      return normName(p.name) === normName(pick.name) && (!p.pid || !pick.pid);
    });
  }

  /* Prueft einen Pick. pick = {m, pid?, name, verein, pos, mw, manuell}
   * liefert {ok, fehler?, slot?, warnung?} */
  function pruefen(e, d, pick, jetzt, alsAdmin) {
    var st = stand(e, d, jetzt);
    if (st.fertig) return {ok: false, fehler: "Der Draft ist beendet."};
    if (!st.gestartet && !alsAdmin) return {ok: false, fehler: "Der Draft hat noch nicht begonnen."};
    if (e.reihenfolge.indexOf(pick.m) < 0) return {ok: false, fehler: "Unbekannter Manager."};
    var frei = offeneSlots(st, pick.m, jetzt, d);
    if (!frei.length) {
      var gesperrt = st.slots.filter(function (s) { return s.m === pick.m && !s.pick && s.ausgesetzt && s.verpasst && sperre(s.ausgesetzt, d, jetzt); })[0];
      if (gesperrt) { var sp = sperre(gesperrt.ausgesetzt, d, jetzt);
        return {ok: false, fehler: "Noch gesperrt (ausgesetzt)" + (sp.picks ? " – noch " + sp.picks + " Pick" + (sp.picks > 1 ? "s" : "") + " anderer Manager" : "") +
          (sp.bis ? " – bis " + new Date(sp.bis).toLocaleString("de-DE", {timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"}) + " Uhr" : "") + "."}; }
      return {ok: false, fehler: "Du bist gerade nicht am Zug."};
    }
    if (!pick.name) return {ok: false, fehler: "Spielername fehlt."};
    if (vergeben(d, pick)) return {ok: false, fehler: pick.name + " ist schon vergeben."};
    var max = e.max_je_verein || 2;
    if (!pick.manuell && pick.verein && vereinsZahl(d, pick.m, pick.verein) >= max)
      return {ok: false, fehler: "Schon " + max + " Spieler von " + pick.verein + " im Kader."};
    var warnung = null, kosten = pick.manuell ? 0 : (pick.mw || 0), neu = ausgaben(d, pick.m) + kosten;
    if (kosten > spielraum(e, d, pick.m)) {
      var frei = Math.max(0, spielraum(e, d, pick.m));
      return {ok: false, fehler: (e.budget_hart ? "Budget reicht nicht" : "Mehr als " + Math.round((e.minus_quote || 0) * 100) + " % des Budgets im Minus") +
        " – maximal noch " + (Math.floor(frei / 1e5) / 10).toLocaleString("de-DE") + " Mio. möglich."};
    }
    if (neu > e.budget) warnung = "Im Minus: " + (Math.round((e.budget - neu) / 1e5) / 10).toLocaleString("de-DE") + " Mio.";
    return {ok: true, slot: frei[0], warnung: warnung};
  }

  return {stand: stand, pruefen: pruefen, offeneSlots: offeneSlots, sperre: sperre, slots: slots, kader: kader,
    ausgaben: ausgaben, mwStand: mwStand, grenze: grenze, spielraum: spielraum, vereinsZahl: vereinsZahl, normName: normName, vergeben: vergeben,
    plusLaufzeit: plusLaufzeit, laufzeit: laufzeit, pausenListe: pausenListe, teile: teile, berlin: berlin};
})();



const REPO = "kickbase-bundesliga/sglde";
const DATEI = "draft/draft.json";
const CONFIG = "config/sglde.json";
const ERLAUBT = ["https://kickbase-bundesliga.github.io", "http://localhost:8000", "http://127.0.0.1:8000"];
const POS = {"Tor": "TW", "Abwehr": "ABW", "Mittelfeld": "MF", "Sturm": "ST"};

function cors(req) {
  const o = req.headers.get("Origin") || "";
  return {"Access-Control-Allow-Origin": ERLAUBT.includes(o) ? o : ERLAUBT[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"};
}
function antwort(req, daten, status) {
  return new Response(JSON.stringify(daten), {status: status || 200,
    headers: Object.assign({"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}, cors(req))});
}

// ---------------------------------------------------------------- GitHub
async function gh(env, pfad, opt) {
  opt = opt || {};
  const headers = {"Authorization": "Bearer " + env.GITHUB_TOKEN, "Accept": "application/vnd.github+json",
    "User-Agent": "sglde-draft-worker", "X-GitHub-Api-Version": "2022-11-28"};
  if (opt.etag) headers["If-None-Match"] = opt.etag;
  return fetch("https://api.github.com/repos/" + REPO + "/contents/" + pfad + (opt.method ? "" : "?ref=main"), {
    method: opt.method || "GET", headers, body: opt.body ? JSON.stringify(opt.body) : undefined});
}
function b64decode(s) { const bin = atob(s.replace(/\n/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))); }
function b64encode(s) { const b = new TextEncoder().encode(s); let bin = ""; for (const x of b) bin += String.fromCharCode(x); return btoa(bin); }
function limitFehler(r, pfad) {
  const reset = Number(r.headers.get("x-ratelimit-reset") || 0);
  if ((r.status === 403 || r.status === 429) && (r.headers.get("x-ratelimit-remaining") === "0" || r.status === 429)) {
    const uhr = reset ? new Date(reset * 1000).toLocaleTimeString("de-DE", {timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit"}) : "?";
    return new Error("GitHub-Abruflimit erreicht – wieder frei ab ca. " + uhr + " Uhr.");
  }
  return new Error("GitHub " + pfad + ": " + r.status);
}

// Bedingte Abrufe (ETag): Antwortet GitHub mit 304 "unveraendert", zaehlt das NICHT gegen das Stundenlimit.
const dateiCache = {};
async function datei(env, pfad) {
  const alt = dateiCache[pfad];
  const r = await gh(env, pfad, {etag: alt && alt.etag});
  if (r.status === 304 && alt) return alt;
  if (!r.ok) {
    if (alt) return alt;           // lieber den letzten bekannten Stand als einen Fehler
    throw limitFehler(r, pfad);
  }
  const j = await r.json();
  const wert = {daten: JSON.parse(b64decode(j.content)), sha: j.sha, etag: r.headers.get("etag")};
  dateiCache[pfad] = wert;
  return wert;
}

// Einstellungen 10 Minuten merken, Draft-Stand hoechstens alle 4 Sekunden (meist nur "unveraendert").
let cache = {zeit: 0, wert: null}, statisch = {zeit: 0, e: null};
async function laden(env, frisch) {
  if (!frisch && cache.wert && Date.now() - cache.zeit < 4000) return cache.wert;
  if (!statisch.e || Date.now() - statisch.zeit > 600000) {
    const c = await datei(env, CONFIG);
    statisch = {zeit: Date.now(), e: c.daten.draft};
  }
  const d = await datei(env, DATEI);
  cache = {zeit: Date.now(), wert: {e: statisch.e, d: d.daten, sha: d.sha}};
  return cache.wert;
}
async function speichern(env, d, sha, nachricht) {
  const r = await gh(env, DATEI, {method: "PUT", body: {message: nachricht, sha,
    content: b64encode(JSON.stringify(d, null, 1) + "\n"), committer: {name: "sglde-draft", email: "41898282+github-actions[bot]@users.noreply.github.com"}}});
  if (r.status === 409 || r.status === 422) { cache.zeit = 0; delete dateiCache[DATEI]; return false; } // jemand war schneller -> neu laden und nochmal
  if (!r.ok) {
    const lf = limitFehler(r, DATEI);
    if (lf.message.startsWith("GitHub-Abruflimit")) throw lf;
    throw new Error("Speichern fehlgeschlagen: " + r.status + " " + (await r.text()).slice(0, 200));
  }
  const j = await r.json().catch(() => null), neuSha = j && j.content && j.content.sha;
  if (neuSha) {
    dateiCache[DATEI] = {daten: d, sha: neuSha, etag: null};
    cache = {zeit: Date.now(), wert: {e: statisch.e || (cache.wert && cache.wert.e), d, sha: neuSha}};
  } else { cache.zeit = 0; delete dateiCache[DATEI]; }
  return true;
}

// ---------------------------------------------------------------- Spielerliste (Marktwerte von der KBL-Seite)
let pool = {zeit: 0, liste: null};
async function spieler(e, pid) {
  if (!pool.liste || Date.now() - pool.zeit > 10 * 60000) {
    const r = await fetch(e.spielerliste, {cf: {cacheTtl: 300}});
    if (!r.ok) throw new Error("Spielerliste nicht erreichbar (" + r.status + ")");
    const j = await r.json();
    const karte = {};
    j.spieler.forEach(z => karte[String(z[0])] = z);
    pool = {zeit: Date.now(), liste: karte, stand: j.stand};
  }
  const z = pool.liste[String(pid)];
  if (!z) return null;
  return {pid: String(z[0]), name: (z[14] ? z[14] + " " : "") + z[1], verein: z[2], pos: POS[z[4]] || z[4], mw: z[5], mw_stand: pool.stand};
}

// ---------------------------------------------------------------- PIN
async function hash(pin) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("sglde-draft:" + String(pin).trim()));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function wer(env, m, pin) { // -> {manager: bool, admin: name|null}
  const pins = JSON.parse(env.PINS || "{}"), h = await hash(pin);
  let admin = null;
  for (const [n, a] of Object.entries(pins.admin || {})) if (a === h) admin = n;
  return {manager: !!m && (pins.manager || {})[m] === h, admin};
}
const fehlversuche = new Map();
function gesperrt(ip) { const f = fehlversuche.get(ip); return f && f.n >= 8 && Date.now() - f.t < 10 * 60000; }
function fehlschlag(ip) { const f = fehlversuche.get(ip) || {n: 0, t: 0}; f.n = Date.now() - f.t > 10 * 60000 ? 1 : f.n + 1; f.t = Date.now(); fehlversuche.set(ip, f); }

// ---------------------------------------------------------------- Aktionen
async function pickEintragen(env, e0, eingabe, von, alsAdmin) {
  for (let versuch = 0; versuch < 4; versuch++) {
    const {e, d, sha} = await laden(env, true);
    const jetzt = Date.now();
    let pick;
    if (eingabe.manuell) {
      const mn = eingabe.manuell;
      const name = String(mn.name || "").trim().slice(0, 60), verein = String(mn.verein || "").trim().slice(0, 40);
      if (!name) return {ok: false, fehler: "Name fehlt."};
      pick = {m: eingabe.m, pid: null, name, verein, pos: String(mn.pos || "").slice(0, 3), mw: 0, manuell: true};
    } else {
      const s = await spieler(e, eingabe.pid);
      if (!s) return {ok: false, fehler: "Spieler nicht in der Spielerliste."};
      pick = Object.assign({m: eingabe.m, manuell: false}, s);
    }
    const p = DraftLogik.pruefen(e, d, pick, jetzt, alsAdmin);
    if (!p.ok) return p;
    const eintrag = Object.assign({nr: p.slot.nr, runde: p.slot.runde}, pick, {zeit: new Date(jetzt).toISOString(), von});
    if (!pick.manuell) {
      const soll = DraftLogik.mwStand(jetzt, e);
      eintrag.mw_soll = soll;
      if (!pick.mw_stand || pick.mw_stand < soll) eintrag.mw_vorlaeufig = true; // neue MW (22:04) noch nicht in der Liste
    }
    if (p.slot.verpasst) eintrag.nachgeholt = true;
    d.picks = (d.picks || []).concat(eintrag).sort((a, b) => a.nr - b.nr);
    const name = (e.namen && e.namen[pick.m]) || pick.m;
    if (await speichern(env, d, sha, "Draft: Pick " + p.slot.nr + " " + name + " – " + pick.name + (von !== pick.m ? " (" + von + ")" : "")))
      return {ok: true, pick: eintrag, warnung: p.warnung};
  }
  return {ok: false, fehler: "Gerade viel los – bitte nochmal versuchen."};
}

// ---------------------------------------------------------------- MW nachtragen
// Picks nach dem MW-Update (22:04) wurden mit dem alten MW gespeichert (mw_vorlaeufig). Sobald die
// KBL-Tagesliste vom Soll-Datum existiert, wird der MW daraus gesetzt.
const MW_CSV = "https://raw.githubusercontent.com/kickbase-bundesliga/kickbase-bundesliga.github.io/main/marktwerte/bundesliga/";
let letzteKorrektur = 0;
async function tagesliste(datum) {
  const r = await fetch(MW_CSV + datum + ".csv", {cf: {cacheTtl: 300}});
  if (!r.ok) return null;
  const karte = {};
  (await r.text()).split(/\r?\n/).slice(1).forEach(z => { const f = z.split(";"); if (f.length >= 6) karte[f[0]] = +f[5]; });
  return karte;
}
async function mwNachtragen(env) {
  if (Date.now() - letzteKorrektur < 5 * 60000) return;
  letzteKorrektur = Date.now();
  for (let versuch = 0; versuch < 3; versuch++) {
    const {d, sha} = await laden(env, true);
    const offen = (d.picks || []).filter(p => p.mw_vorlaeufig && p.mw_soll && p.pid);
    if (!offen.length) return;
    const listen = {}, texte = [];
    for (const p of offen) {
      if (!(p.mw_soll in listen)) listen[p.mw_soll] = await tagesliste(p.mw_soll);
      const l = listen[p.mw_soll];
      if (!l) continue;
      const neu = l[String(p.pid)];
      if (neu == null) continue;
      texte.push("Pick " + p.nr + " " + p.name + ": " + (p.mw / 1e6).toFixed(2) + " → " + (neu / 1e6).toFixed(2) + " Mio.");
      p.mw_alt = p.mw; p.mw = neu; p.mw_stand = p.mw_soll; delete p.mw_vorlaeufig;
    }
    if (!texte.length) return;
    d.log = d.log || [];
    d.log.push({zeit: new Date().toISOString(), admin: "System", text: "MW nach 22:04-Update angepasst – " + texte.join("; ")});
    if (await speichern(env, d, sha, "Draft: MW nachgetragen (" + texte.length + " Pick" + (texte.length > 1 ? "s" : "") + ")")) return;
  }
}

async function adminAktion(env, b, admin) {
  for (let versuch = 0; versuch < 4; versuch++) {
    const {e, d, sha} = await laden(env, true);
    const jetzt = new Date().toISOString();
    d.pausen = d.pausen || []; d.log = d.log || [];
    let text;
    if (b.aktion === "loeschen") {
      const p = (d.picks || []).find(x => x.nr === +b.nr);
      if (!p) return {ok: false, fehler: "Pick " + b.nr + " gibt es nicht."};
      d.picks = d.picks.filter(x => x.nr !== +b.nr);
      text = "Pick " + b.nr + " gelöscht (" + p.name + ")";
    } else if (b.aktion === "pause") {
      if (d.pausen.some(p => !p.bis)) return {ok: false, fehler: "Läuft schon eine Pause."};
      d.pausen.push({von: jetzt, bis: null, grund: String(b.grund || "").slice(0, 100)});
      text = "Clock pausiert";
    } else if (b.aktion === "weiter") {
      const p = d.pausen.find(x => !x.bis);
      if (!p) return {ok: false, fehler: "Keine laufende Pause."};
      p.bis = jetzt; text = "Clock läuft weiter";
    } else if (b.aktion === "verknuepfen") {
      const p = (d.picks || []).find(x => x.nr === +b.nr);
      if (!p || !p.manuell) return {ok: false, fehler: "Pick " + b.nr + " ist kein manueller Spieler."};
      const s = await spieler(e, b.pid);
      if (!s) return {ok: false, fehler: "Spieler nicht in der Spielerliste."};
      Object.assign(p, {pid: s.pid, kickbase_name: s.name, verein_jetzt: s.verein, pos: s.pos});
      text = "Pick " + b.nr + " verknüpft mit " + s.name + " (bleibt 0 € und ohne Vereinsgrenze)";
    } else if (b.aktion === "aussetzen") {
      // naechster offener (laufender oder kommender, nicht schon verpasster) Pick des Managers
      const st = DraftLogik.stand(e, d, Date.now());
      d.aussetzen = d.aussetzen || [];
      const s = st.slots.find(x => x.m === b.m && !x.pick && !x.verpasst && !d.aussetzen.some(a => a.nr === x.nr));
      if (!s) return {ok: false, fehler: "Kein offener Pick für diesen Manager."};
      const eintrag = {nr: s.nr, m: b.m, zeit: jetzt, admin, grund: String(b.grund || "").slice(0, 100)};
      const sp = Math.max(0, Math.min(200, parseInt(b.sperre_picks, 10) || 0)), sh = Math.max(0, Math.min(240, parseFloat(b.sperre_stunden) || 0));
      if (sp) eintrag.sperre_picks = sp;
      if (sh) eintrag.sperre_bis = new Date(Date.now() + sh * 3600000).toISOString();
      d.aussetzen.push(eintrag);
      text = ((e.namen && e.namen[b.m]) || b.m) + " setzt bei Pick " + s.nr + " aus" +
        (sp ? ", Nachpicken erst nach " + sp + " weiteren Picks" : "") + (sh ? (sp ? " und" : ",") + " frühestens in " + sh + " h" : "") +
        (b.grund ? " (" + String(b.grund).slice(0, 100) + ")" : "");
    } else if (b.aktion === "aussetzen_weg") {
      const a = (d.aussetzen || []).find(x => x.nr === +b.nr);
      if (!a) return {ok: false, fehler: "Kein Aussetzen bei Pick " + b.nr + "."};
      d.aussetzen = d.aussetzen.filter(x => x.nr !== +b.nr);
      text = "Aussetzen bei Pick " + b.nr + " zurückgenommen";
    } else if (b.aktion === "mw") {
      letzteKorrektur = 0; await mwNachtragen(env);
      return {ok: true, text: "MW-Prüfung ausgeführt"};
    } else {
      return {ok: false, fehler: "Unbekannte Aktion."};
    }
    d.log.push({zeit: jetzt, admin, text});
    if (await speichern(env, d, sha, "Draft (Admin " + admin + "): " + text)) return {ok: true, text};
  }
  return {ok: false, fehler: "Gerade viel los – bitte nochmal versuchen."};
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, {headers: cors(req)});
    const url = new URL(req.url), ip = req.headers.get("CF-Connecting-IP") || "?";
    try {
      if (req.method === "GET" && url.pathname === "/stand") {
        if (ctx && ctx.waitUntil) ctx.waitUntil(mwNachtragen(env).catch(() => {}));
        const {e, d} = await laden(env, false);
        return antwort(req, {einstellungen: e, draft: d, jetzt: new Date().toISOString()});
      }
      if (req.method !== "POST") return antwort(req, {ok: false, fehler: "Nicht gefunden."}, 404);
      if (gesperrt(ip)) return antwort(req, {ok: false, fehler: "Zu viele falsche PINs – in 10 Minuten nochmal."}, 429);
      const b = await req.json().catch(() => ({}));
      const w = await wer(env, b.m, b.pin);
      if (url.pathname === "/anmelden") {
        if (!w.manager && !w.admin) { fehlschlag(ip); return antwort(req, {ok: false, fehler: "PIN falsch."}, 403); }
        return antwort(req, {ok: true, manager: w.manager, admin: w.admin});
      }
      if (url.pathname === "/pick") {
        if (!w.manager && !w.admin) { fehlschlag(ip); return antwort(req, {ok: false, fehler: "PIN falsch."}, 403); }
        if (!b.pid && !b.manuell) return antwort(req, {ok: false, fehler: "Kein Spieler gewählt."}, 400);
        const r = await pickEintragen(env, null, b, w.manager ? b.m : "Admin " + w.admin, !w.manager && !!w.admin);
        return antwort(req, r, r.ok ? 200 : 409);
      }
      if (url.pathname === "/merkliste") {
        // private Merkliste je Manager (Cloudflare KV, nicht im oeffentlichen Repo)
        if (!w.manager) { fehlschlag(ip); return antwort(req, {ok: false, fehler: "PIN falsch."}, 403); }
        if (!env.MERK) return antwort(req, {ok: false, fehler: "Merkliste nicht eingerichtet."}, 501);
        const schluessel = "merk:" + b.m;
        if (Array.isArray(b.liste)) {
          const liste = [...new Set(b.liste.map(String).filter(x => /^\d{1,10}$/.test(x)))].slice(0, 400);
          await env.MERK.put(schluessel, JSON.stringify({liste, zeit: new Date().toISOString()}));
          return antwort(req, {ok: true, liste});
        }
        const alt = JSON.parse((await env.MERK.get(schluessel)) || "{}");
        return antwort(req, {ok: true, liste: alt.liste || []});
      }
      if (url.pathname === "/admin") {
        if (!w.admin) { fehlschlag(ip); return antwort(req, {ok: false, fehler: "Admin-PIN falsch."}, 403); }
        const r = await adminAktion(env, b, w.admin);
        return antwort(req, r, r.ok ? 200 : 409);
      }
      return antwort(req, {ok: false, fehler: "Nicht gefunden."}, 404);
    } catch (err) {
      return antwort(req, {ok: false, fehler: String(err.message || err)}, 500);
    }
  }
};
