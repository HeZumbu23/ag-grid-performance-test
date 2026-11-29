#!/usr/bin/env python3
"""
ag-grid-perf – Backend (Python3-CGI) fuer den AG-Grid Server-Side-Row-Model Performancetest.

Aktionen (Parameter ?action=...):
  GET  schema    -> Spaltendefinitionen + Status der Datenbank
  POST seed      -> {"from": int, "count": int}   Testdaten-Block erzeugen
  POST rows      -> {"startRow","endRow","sortModel","filterModel"}  Block fuer das Grid
  POST resolve   -> {"startIndex","count","sortModel","filterModel"} Zeilen-IDs ab Index
  POST update    -> {"ids":[..], "fields":[..], "data":[[..],..]}    Zellen schreiben
  POST reset     -> Datenbank loeschen

Persistenz: SQLite in $APP_DATA_DIR/ag-grid-perf.db (Repo-Checkout ist read-only).
"""
import json
import os
import random
import re
import sqlite3
import sys
import time
from datetime import date, datetime, timedelta

APP_NAME = "ag-grid-perf"
TOTAL_ROWS = 300_000
TABLE = "grid_data"
MAX_SEED_CHUNK = 50_000
MAX_BLOCK = 5_000

DATA_DIR = os.environ.get("APP_DATA_DIR", ".")
DB_PATH = os.environ.get("AG_GRID_PERF_DB", os.path.join(DATA_DIR, "ag-grid-perf.db"))


# --------------------------------------------------------------------------- logging
def log(level, msg):
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] [{APP_NAME}] [{level}] {msg}"
    # stdout ist bei CGI die HTTP-Antwort, daher bleibt nur stderr. Konvention: stderr = ERROR.
    # INFO/WARN/DEBUG nur, wenn im Manager AG_GRID_PERF_LOG=1 gesetzt ist.
    if level == "ERROR" or os.environ.get("AG_GRID_PERF_LOG") == "1":
        print(line, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- schema
# 10 fachliche Spaltentypen x 6 = 60 Datenspalten (+ ID)
BASE_COLUMNS = [
    ("Name", "text"),
    ("Stadt", "category"),
    ("Menge", "int"),
    ("Preis", "float"),
    ("Datum", "date"),
    ("Aktiv", "bool"),
    ("Status", "category"),
    ("Code", "text"),
    ("Betrag", "float"),
    ("Score", "int"),
]
COLUMNS = []
for i in range(60):
    base, typ = BASE_COLUMNS[i % len(BASE_COLUMNS)]
    COLUMNS.append({"field": f"c{i + 1:02d}", "header": f"{base} {i // len(BASE_COLUMNS) + 1}",
                    "type": typ, "base": base})
COL_BY_FIELD = {c["field"]: c for c in COLUMNS}
SQL_TYPES = {"text": "TEXT", "category": "TEXT", "date": "TEXT", "int": "INTEGER", "float": "REAL", "bool": "INTEGER"}

CITIES = ["Berlin", "Hamburg", "Muenchen", "Koeln", "Frankfurt", "Stuttgart", "Duesseldorf", "Leipzig",
          "Dortmund", "Essen", "Bremen", "Dresden", "Hannover", "Nuernberg", "Wien", "Zuerich"]
STATUS = ["offen", "in Arbeit", "geprueft", "freigegeben", "abgelehnt", "archiviert"]
FIRST = ["Anna", "Ben", "Clara", "David", "Emma", "Felix", "Greta", "Hannes", "Ida", "Jonas",
         "Klara", "Lukas", "Mia", "Noah", "Olga", "Paul", "Rosa", "Simon", "Tara", "Uwe"]
LAST = ["Mueller", "Schmidt", "Schneider", "Fischer", "Weber", "Meyer", "Wagner", "Becker",
        "Schulz", "Hoffmann", "Koch", "Richter", "Klein", "Wolf", "Neumann", "Braun"]
BASE_DATE = date(2015, 1, 1)


def connect():
    con = sqlite3.connect(DB_PATH, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA cache_size=-64000")
    con.execute("PRAGMA temp_store=MEMORY")
    return con


def ensure_schema(con):
    cols = ", ".join(f'{c["field"]} {SQL_TYPES[c["type"]]}' for c in COLUMNS)
    con.execute(f"CREATE TABLE IF NOT EXISTS {TABLE} (id INTEGER PRIMARY KEY, {cols})")
    con.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)")
    con.execute("CREATE TABLE IF NOT EXISTS count_cache (k TEXT PRIMARY KEY, n INTEGER)")


def meta_get(con, k, default=None):
    r = con.execute("SELECT v FROM meta WHERE k=?", (k,)).fetchone()
    return r[0] if r else default


def meta_set(con, k, v):
    con.execute("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", (k, str(v)))


def gen_value(rnd, typ, base):
    if typ == "text":
        if base == "Name":
            return f"{rnd.choice(FIRST)} {rnd.choice(LAST)}"
        return f"{rnd.choice('ABCDEFGHJKLMNPQRSTUVWXYZ')}{rnd.choice('ABCDEFGHJKLMNPQRSTUVWXYZ')}-{rnd.randint(1000, 99999)}"
    if typ == "category":
        return rnd.choice(CITIES if base == "Stadt" else STATUS)
    if typ == "int":
        return rnd.randint(0, 10_000)
    if typ == "float":
        return round(rnd.uniform(0, 100_000), 2)
    if typ == "date":
        return (BASE_DATE + timedelta(days=rnd.randint(0, 4000))).isoformat()
    if typ == "bool":
        return rnd.randint(0, 1)
    return None


# --------------------------------------------------------------------------- query building
def build_where(filter_model):
    clauses, params = [], []
    for field, fm in (filter_model or {}).items():
        if field not in COL_BY_FIELD and field != "id":
            continue
        sql, p = filter_clause(field, fm)
        if sql:
            clauses.append(sql)
            params.extend(p)
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def filter_clause(field, fm):
    if "conditions" in fm and fm.get("operator"):
        parts, params = [], []
        for c in fm["conditions"]:
            s, p = filter_clause(field, c)
            if s:
                parts.append(s)
                params.extend(p)
        if not parts:
            return "", []
        op = " OR " if fm["operator"].upper() == "OR" else " AND "
        return "(" + op.join(parts) + ")", params

    ftype = fm.get("filterType")
    t = fm.get("type")
    col = field
    if ftype == "text":
        v = fm.get("filter")
        v = "" if v is None else str(v)
        m = {
            "contains": (f"{col} LIKE ? ESCAPE '\\'", f"%{esc_like(v)}%"),
            "notContains": (f"({col} IS NULL OR {col} NOT LIKE ? ESCAPE '\\')", f"%{esc_like(v)}%"),
            "equals": (f"{col} = ? COLLATE NOCASE", v),
            "notEqual": (f"({col} IS NULL OR {col} <> ? COLLATE NOCASE)", v),
            "startsWith": (f"{col} LIKE ? ESCAPE '\\'", f"{esc_like(v)}%"),
            "endsWith": (f"{col} LIKE ? ESCAPE '\\'", f"%{esc_like(v)}"),
        }
        if t == "blank":
            return f"({col} IS NULL OR {col} = '')", []
        if t == "notBlank":
            return f"({col} IS NOT NULL AND {col} <> '')", []
        if t in m:
            return m[t][0], [m[t][1]]
        return "", []
    if ftype in ("number", "date"):
        if ftype == "number":
            v1, v2 = fm.get("filter"), fm.get("filterTo")
        else:
            v1 = (fm.get("dateFrom") or "")[:10] or None
            v2 = (fm.get("dateTo") or "")[:10] or None
        ops = {"equals": "=", "notEqual": "<>", "lessThan": "<", "lessThanOrEqual": "<=",
               "greaterThan": ">", "greaterThanOrEqual": ">="}
        if t == "blank":
            return f"{col} IS NULL", []
        if t == "notBlank":
            return f"{col} IS NOT NULL", []
        if t == "inRange" and v1 is not None and v2 is not None:
            return f"{col} BETWEEN ? AND ?", [v1, v2]
        if t in ops and v1 is not None:
            return f"{col} {ops[t]} ?", [v1]
        return "", []
    return "", []


def esc_like(v):
    return v.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def build_order(sort_model):
    parts = []
    for s in sort_model or []:
        col = s.get("colId")
        if col in COL_BY_FIELD or col == "id":
            parts.append(f'{col} {"DESC" if s.get("sort") == "desc" else "ASC"}')
    parts.append("id ASC")  # stabile Reihenfolge
    return " ORDER BY " + ", ".join(parts)


def row_count(con, where, params, filter_model):
    if not where:
        return int(meta_get(con, "row_count", 0))
    key = json.dumps(filter_model, sort_keys=True)
    r = con.execute("SELECT n FROM count_cache WHERE k=?", (key,)).fetchone()
    if r:
        return r[0]
    n = con.execute(f"SELECT COUNT(*) FROM {TABLE}{where}", params).fetchone()[0]
    con.execute("INSERT OR REPLACE INTO count_cache (k, n) VALUES (?, ?)", (key, n))
    con.commit()
    return n


# --------------------------------------------------------------------------- value coercion
NUM_DE = re.compile(r"^-?\d{1,3}(\.\d{3})+(,\d+)?$")


def coerce(typ, raw):
    """Wert aus Editor/Excel in den Spaltentyp wandeln. Rueckgabe (wert, ok)."""
    if raw is None:
        return None, True
    if isinstance(raw, bool):
        raw = int(raw)
    if isinstance(raw, (int, float)) and typ in ("int", "float", "bool"):
        v = raw
        if typ == "int":
            return int(round(v)), True
        if typ == "bool":
            return 1 if v else 0, True
        return float(v), True
    s = str(raw).strip()
    if s == "":
        return None, True
    if typ in ("text", "category"):
        return str(raw), True
    if typ in ("int", "float"):
        t = s.replace(" ", "").replace(" ", "").replace("€", "")
        if NUM_DE.match(t):
            t = t.replace(".", "").replace(",", ".")
        elif "," in t and "." not in t:
            t = t.replace(",", ".")
        elif "," in t and "." in t:  # 1,234.56
            t = t.replace(",", "")
        try:
            f = float(t)
        except ValueError:
            return None, False
        return (int(round(f)), True) if typ == "int" else (f, True)
    if typ == "bool":
        low = s.lower()
        if low in ("1", "true", "wahr", "ja", "yes", "x", "y"):
            return 1, True
        if low in ("0", "false", "falsch", "nein", "no", "n", "-"):
            return 0, True
        return None, False
    if typ == "date":
        for fmt in ("%Y-%m-%d", "%d.%m.%Y", "%d.%m.%y", "%m/%d/%Y", "%Y-%m-%dT%H:%M:%S"):
            try:
                return datetime.strptime(s[:19] if "T" in s else s, fmt).date().isoformat(), True
            except ValueError:
                pass
        try:  # Excel-Seriennummer
            n = float(s.replace(",", "."))
            if 0 < n < 100000:
                return (date(1899, 12, 30) + timedelta(days=int(n))).isoformat(), True
        except ValueError:
            pass
        return None, False
    return s, True


# --------------------------------------------------------------------------- actions
def act_schema(con, _body):
    cols = [dict(c, values=(CITIES if c["base"] == "Stadt" else STATUS)) if c["type"] == "category" else c
            for c in COLUMNS]
    return {
        "columns": cols,
        "rowCount": int(meta_get(con, "row_count", 0)),
        "targetRows": TOTAL_ROWS,
        "db": os.path.basename(DB_PATH),
    }


def act_seed(con, body):
    start = int(body.get("from", 0))
    count = min(int(body.get("count", 20_000)), MAX_SEED_CHUNK)
    end = min(start + count, TOTAL_ROWS)
    if start == 0:
        con.execute(f"DELETE FROM {TABLE}")
        con.execute("DELETE FROM count_cache")
        meta_set(con, "row_count", 0)
        con.commit()
    t0 = time.perf_counter()
    con.execute("PRAGMA synchronous=OFF")
    placeholders = ",".join(["?"] * (len(COLUMNS) + 1))
    types = [(c["type"], c["base"]) for c in COLUMNS]
    rows = []
    for rid in range(start + 1, end + 1):
        rnd = random.Random(rid)
        rows.append([rid] + [gen_value(rnd, typ, base) for typ, base in types])
    t1 = time.perf_counter()
    con.executemany(f"INSERT OR REPLACE INTO {TABLE} VALUES ({placeholders})", rows)
    n = con.execute(f"SELECT MAX(id) FROM {TABLE}").fetchone()[0] or 0
    meta_set(con, "row_count", n)
    con.execute("DELETE FROM count_cache")
    con.commit()
    t2 = time.perf_counter()
    log("INFO", f"seed {start}-{end}: gen {1000 * (t1 - t0):.0f} ms, insert {1000 * (t2 - t1):.0f} ms")
    return {"from": start, "to": end, "rowCount": n, "done": end >= TOTAL_ROWS,
            "genMs": round(1000 * (t1 - t0), 1), "insertMs": round(1000 * (t2 - t1), 1)}


def act_rows(con, body):
    start = max(0, int(body.get("startRow", 0)))
    end = int(body.get("endRow", start + 100))
    limit = max(0, min(end - start, MAX_BLOCK))
    where, params = build_where(body.get("filterModel"))
    order = build_order(body.get("sortModel"))
    t0 = time.perf_counter()
    cur = con.execute(f"SELECT * FROM {TABLE}{where}{order} LIMIT ? OFFSET ?", params + [limit, start])
    names = [d[0] for d in cur.description]
    bool_idx = [i for i, n in enumerate(names) if n in COL_BY_FIELD and COL_BY_FIELD[n]["type"] == "bool"]
    rows = []
    for r in cur.fetchall():
        d = dict(zip(names, r))
        for i in bool_idx:
            v = r[i]
            d[names[i]] = None if v is None else bool(v)
        rows.append(d)
    t1 = time.perf_counter()
    total = row_count(con, where, params, body.get("filterModel"))
    t2 = time.perf_counter()
    return {"rows": rows, "lastRow": total, "queryMs": round(1000 * (t1 - t0), 1),
            "countMs": round(1000 * (t2 - t1), 1)}


def act_resolve(con, body):
    start = max(0, int(body.get("startIndex", 0)))
    count = max(0, int(body.get("count", 0)))
    where, params = build_where(body.get("filterModel"))
    order = build_order(body.get("sortModel"))
    t0 = time.perf_counter()
    ids = [r[0] for r in con.execute(f"SELECT id FROM {TABLE}{where}{order} LIMIT ? OFFSET ?",
                                     params + [count, start])]
    return {"ids": ids, "queryMs": round(1000 * (time.perf_counter() - t0), 1)}


def act_update(con, body):
    ids = body.get("ids") or []
    fields = body.get("fields") or []
    data = body.get("data") or []
    for f in fields:
        if f not in COL_BY_FIELD:
            raise ValueError(f"unbekannte Spalte: {f}")
    if len(ids) != len(data):
        raise ValueError("ids und data muessen gleich lang sein")
    t0 = time.perf_counter()
    invalid = 0
    types = [COL_BY_FIELD[f]["type"] for f in fields]
    # Je Zeile koennen unterschiedlich viele Werte kommen (ungleichmaessiger Paste) ->
    # nach Spaltenanzahl gruppieren und je Gruppe ein executemany.
    groups = {}
    result = []
    for rid, vals in zip(ids, data):
        n = min(len(vals), len(fields))
        out = []
        for j in range(n):
            v, ok = coerce(types[j], vals[j])
            if not ok:
                invalid += 1
            out.append(v)
        groups.setdefault(n, []).append(out + [int(rid)])
        result.append(out)
    t1 = time.perf_counter()
    cells = 0
    for n, rows in groups.items():
        if n == 0:
            continue
        sets = ", ".join(f"{f}=?" for f in fields[:n])
        con.executemany(f"UPDATE {TABLE} SET {sets} WHERE id=?", rows)
        cells += n * len(rows)
    con.execute("DELETE FROM count_cache")
    con.commit()
    t2 = time.perf_counter()
    if len(ids) > 1:
        log("INFO", f"update {len(ids)} Zeilen / {cells} Zellen: coerce {1000 * (t1 - t0):.0f} ms, "
                    f"write {1000 * (t2 - t1):.0f} ms, ungueltig {invalid}")
    resp = {"rows": len(ids), "cells": cells, "invalid": invalid,
            "coerceMs": round(1000 * (t1 - t0), 1), "writeMs": round(1000 * (t2 - t1), 1)}
    if len(ids) <= 500:  # kleine Updates: gespeicherte Werte zurueckgeben
        resp["values"] = [[(bool(v) if types[j] == "bool" and v is not None else v) for j, v in enumerate(r)]
                          for r in result]
    return resp


def act_reset(con, _body):
    con.execute(f"DROP TABLE IF EXISTS {TABLE}")
    con.execute("DELETE FROM meta")
    con.execute("DELETE FROM count_cache")
    con.commit()
    con.execute("VACUUM")
    ensure_schema(con)
    log("WARN", "Datenbank zurueckgesetzt")
    return {"ok": True}


ACTIONS = {"schema": act_schema, "seed": act_seed, "rows": act_rows, "resolve": act_resolve,
           "update": act_update, "reset": act_reset}


def respond(status, payload):
    body = json.dumps(payload, separators=(",", ":"), default=str).encode("utf-8")
    out = sys.stdout.buffer
    out.write(f"Status: {status}\r\nContent-Type: application/json; charset=utf-8\r\n"
              f"Cache-Control: no-store\r\nContent-Length: {len(body)}\r\n\r\n".encode("ascii"))
    out.write(body)
    out.flush()


def main():
    t0 = time.perf_counter()
    qs = os.environ.get("QUERY_STRING", "")
    params = dict(p.split("=", 1) for p in qs.split("&") if "=" in p)
    action = params.get("action", "schema")
    method = os.environ.get("REQUEST_METHOD", "GET")
    try:
        body = {}
        if method == "POST":
            n = int(os.environ.get("CONTENT_LENGTH") or 0)
            if n:
                body = json.loads(sys.stdin.buffer.read(n).decode("utf-8"))
        fn = ACTIONS.get(action)
        if not fn:
            respond("404 Not Found", {"error": f"unbekannte Aktion {action}"})
            return
        if action != "schema" and action != "rows" and method != "POST":
            respond("405 Method Not Allowed", {"error": "POST erforderlich"})
            return
        con = connect()
        ensure_schema(con)
        res = fn(con, body)
        con.close()
        res["serverMs"] = round(1000 * (time.perf_counter() - t0), 1)
        respond("200 OK", res)
    except Exception as e:  # noqa: BLE001
        log("ERROR", f"{action}: {type(e).__name__}: {e}")
        respond("500 Internal Server Error", {"error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    main()
