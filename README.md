# ag-grid-perf – AG Grid Performance-Test

Angular-22-Anwendung mit **AG Grid 36 (Enterprise, Server-Side Row Model)** für einen
Performance-Test mit **60 Spalten × 300.000 Zeilen**, Einzelzellen-Edits und großen
Copy-&-Paste-Vorgängen aus Excel. Das Backend ist ein Python3-CGI-Skript mit SQLite.

Appgarden-App-Name: `ag-grid-perf` (im Manager mit Branch `main` registrieren).

## Struktur

```
frontend/                  gebaute Angular-App (wird ausgeliefert, NICHT von Hand ändern)
backend/cgi-bin/api.py     CGI-Backend (Daten, Sortierung, Filter, Updates)
web/                       Angular-Quellcode (Build -> ../frontend)
tools/devserver.py         lokaler Server, der das Appgarden-Routing nachbildet
.github/workflows/         Auto-Merge claude/** -> main
```

Daten liegen in `$APP_DATA_DIR/ag-grid-perf.db` (SQLite, ca. 150 MB bei 300.000 Zeilen).
Beim ersten Aufruf zeigt die App „Testdaten erzeugen“; der Server erzeugt die Zeilen in
Blöcken à 25.000 (~1 s pro Block, also ~12 s insgesamt).

## Was getestet wird

| Bereich | Umsetzung | Messung |
|---|---|---|
| Virtualisierung / Laden | SSRM mit Blockcache, Sortierung + Filter (Text/Zahl/Datum) serverseitig in SQL | Roundtrip und Serverzeit je Block (Ø/p50/p95/max) |
| Sprung-Test | `ensureIndexVisible` auf zufällige Zeilen, Zeit bis alle sichtbaren Zeilen geladen sind | ms pro Sprung |
| Scroll-Test | kontinuierliches Scrollen über X Sekunden | Ø/min FPS, Frames > 50 ms, geladene Blöcke |
| Einzel-Edit | Zelle bearbeiten → `update` → vom Server normalisierter Wert zurück ins Grid | Roundtrip / Serverzeit |
| Edit-Test | N zufällige Edits nacheinander | wie oben |
| Copy & Paste | `Strg+V` im Grid (Excel-TSV inkl. Quotes, dt. Zahlen-/Datumsformat, WAHR/FALSCH, Excel-Seriendatum); Einzelwert füllt markierten Bereich | Parsen, ID-Auflösung, Upload, Server, Grid-Refresh, Gesamt |
| Paste-Generator | erzeugt N×M Zellen im Excel-Format – „In Zwischenablage“ (danach echtes `Strg+V`) oder „Direkt einfügen“ | wie oben |

Paste funktioniert auch über **nicht geladene Zeilen** hinweg: Die App fragt beim Server die
Zeilen-IDs ab Startindex mit der aktuellen Sortierung/Filterung ab (`resolve`) und schreibt
in Blöcken à 2.500 Zeilen. Kleine Pastes (≤ 2.000 Zeilen, komplett geladen) werden lokal
aktualisiert, große per `refreshServerSide`.

Grid-Parameter (Blockgröße, max. Blöcke im Cache, Debounce, parallele Requests,
Row-Buffer) sind oben einstellbar und bauen das Grid neu auf.

Gemessene Werte lokal (Dev-Server, Headless-Chromium): Block-Roundtrip Ø ~80 ms,
Sprung → sichtbar Ø ~190 ms, Scroll ~60 FPS, Einzel-Edit Ø ~30 ms,
Paste 10.000 × 60 = 600.000 Zellen ~1,2 s.

## AG-Grid-Lizenz

SSRM, Zellbereichsauswahl und Clipboard sind Enterprise-Features. Ohne Lizenz läuft alles
im Trial-Modus (Wasserzeichen + Konsolenhinweis). Ein Lizenzschlüssel kann in der App unter
„Verwaltung“ eingetragen werden (nur im `localStorage` des Browsers).

## Entwicklung

```bash
cd web && npm install && npx ng build      # schreibt nach ../frontend
python3 tools/devserver.py 8000            # http://localhost:8000/ag-grid-perf/
```

Nach Änderungen an `web/` immer neu bauen und `frontend/` mit committen – auf dem Server gibt
es keinen Build-Schritt.

## Logging

Das CGI-Skript loggt im Appgarden-Format `[YYYY-MM-DD HH:MM:SS] [ag-grid-perf] [LEVEL] …`.
Da stdout bei CGI die HTTP-Antwort ist, landen nur Fehler (`[ERROR]`, stderr) im Manager-Log.
Mit der Env-Variable `AG_GRID_PERF_LOG=1` werden zusätzlich INFO-Zeilen (Seed, Bulk-Updates)
geschrieben.
