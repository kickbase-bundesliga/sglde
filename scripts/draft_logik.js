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
if (typeof module !== "undefined") module.exports = DraftLogik;
