"""Saved allocations + store rules (merchandiser remarks).

The live copies sit in Workers KV (written by the dashboard through the Worker API, `alloc:<id>` expires 35 days after
saving, `rule:<id>` carries the rule in its metadata). Each build:
  1. reads them from KV (Cloudflare API) - or from TW_ALLOCS_FILE (JSON) in development,
  2. mirrors them into SNITCH_DB.MAPLEMONK.TW_ALLOC_LOG / TW_ALLOC_RULES (full replace, so the 35-day purge follows KV),
  3. returns daily offline sales since each allocation date (engine/sql/alloc_perf.sql) for the Saved allocations tab,
  4. matches every row of each saved file to B2B_JOURNEY (engine/sql/alloc_b2b.sql): ordered / in transit / inwarded,
     quantity and facility exceptions, lead days; >= verify_pct % of rows found = the order came from this allocation.
Every step is best effort: a failure prints a warning and the dashboard still builds (performance then shows "no data").
"""
import json
import os
import re
from datetime import datetime, timedelta, timezone

import requests

from engine import config as C

IST = timezone(timedelta(hours=5, minutes=30))
LOG_T = "SNITCH_DB.MAPLEMONK.TW_ALLOC_LOG"
RULE_T = "SNITCH_DB.MAPLEMONK.TW_ALLOC_RULES"
ID_RE = re.compile(r"^[a-z0-9]{6,32}$")
SKU_RE = re.compile(r"^[A-Z0-9_-]{1,40}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
KEEP_DAYS = 35


def _kv(path, **params):
    url = ("https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/%s"
           % (C.CF_ACCOUNT_ID.strip(), C.CF_KV_NAMESPACE_ID.strip(), path))
    r = requests.get(url, params=params, headers={"Authorization": "Bearer " + C.CF_API_TOKEN.strip()}, timeout=60)
    r.raise_for_status()
    return r


def _kv_keys(prefix):
    keys, cursor = [], None
    while True:
        j = _kv("keys", prefix=prefix, limit=1000, **({"cursor": cursor} if cursor else {})).json()
        keys += j.get("result", [])
        cursor = (j.get("result_info") or {}).get("cursor")
        if not cursor:
            return keys


def read():
    """-> (allocs [{id, meta, lines}], rules [{id, meta, exp}])"""
    dev = os.environ.get("TW_ALLOCS_FILE")
    if dev:
        j = json.load(open(dev))
        return j.get("allocs", []), j.get("rules", [])
    if not (C.CF_ACCOUNT_ID and C.CF_API_TOKEN and C.CF_KV_NAMESPACE_ID):
        return [], []
    allocs = []
    for k in _kv_keys("alloc:"):
        aid = k["name"][len("alloc:"):]
        if not ID_RE.match(aid):
            continue
        try:
            v = _kv("values/" + k["name"]).json()
            allocs.append({"id": aid, "meta": v.get("meta", {}), "lines": v.get("lines", []), "csv": v.get("csv") or []})
        except Exception as e:                               # expired between list and get, or malformed
            print("  saved allocation %s skipped (%s)" % (aid, e))
    rules = [{"id": k["name"][len("rule:"):], "meta": k.get("metadata") or {},
              "exp": k.get("expiration") or (k.get("metadata") or {}).get("exp") or None}
             for k in _kv_keys("rule:") if ID_RE.match(k["name"][len("rule:"):])]
    return allocs, rules


def _clean(allocs):
    """Validated (alloc_id, name, date, by, bc, sku, type, pack, units, ros, ev, have) rows within the last 35 days."""
    cutoff = (datetime.now(IST) - timedelta(days=KEEP_DAYS)).strftime("%Y-%m-%d")
    rows = []
    for a in allocs:
        m = a.get("meta") or {}
        d = str(m.get("date", ""))
        if not ID_RE.match(a.get("id", "")) or not DATE_RE.match(d) or d < cutoff:
            continue
        for l in a.get("lines") or []:
            sku = str(l.get("sku", "")).upper()
            try:
                bc = int(l.get("bc"))
            except (TypeError, ValueError):
                continue
            if not SKU_RE.match(sku):
                continue
            rows.append((a["id"], str(m.get("name", ""))[:120], d, str(m.get("by", ""))[:40], bc, sku,
                         str(l.get("type", ""))[:10], str(l.get("pack", ""))[:10], int(l.get("units") or 0),
                         float(l.get("ros") or 0), int(l.get("ev") or 0), int(l.get("have") or 0)))
    return rows


def _mirror(cur, rows, rules):
    cur.execute("""CREATE TABLE IF NOT EXISTS %s (ALLOC_ID VARCHAR, ALLOC_NAME VARCHAR, ALLOC_DATE DATE, SAVED_BY VARCHAR,
        BC NUMBER, SKU VARCHAR, LINE_TYPE VARCHAR, PACK_TYPE VARCHAR, UNITS NUMBER, PROJ_ROS FLOAT, EVIDENCE NUMBER,
        HAVE_BEFORE NUMBER, SYNCED_AT TIMESTAMP_LTZ)""" % LOG_T)
    cur.execute("""CREATE TABLE IF NOT EXISTS %s (RULE_ID VARCHAR, BC NUMBER, RULE_TYPE VARCHAR, RULE_VALUE VARCHAR,
        SKU VARCHAR, CATEGORY VARCHAR, REMARK VARCHAR, CREATED_BY VARCHAR, ALLOC_ID VARCHAR, STORE VARCHAR,
        CREATED_AT TIMESTAMP_LTZ, EXPIRES_AT TIMESTAMP_LTZ, SYNCED_AT TIMESTAMP_LTZ)""" % RULE_T)
    for col in ("SO_CODE", "ALLOC_NAME", "RULE_ATTR"):       # added later: sale-order feedback, context after the 35-day delete
        cur.execute("ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s VARCHAR" % (RULE_T, col))
    cur.execute("BEGIN")
    cur.execute("DELETE FROM %s" % LOG_T)
    if rows:
        cur.executemany("INSERT INTO %s (ALLOC_ID, ALLOC_NAME, ALLOC_DATE, SAVED_BY, BC, SKU, LINE_TYPE, PACK_TYPE, UNITS,"
                        " PROJ_ROS, EVIDENCE, HAVE_BEFORE, SYNCED_AT) VALUES (%%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s,"
                        " %%s, %%s, %%s, CURRENT_TIMESTAMP())" % LOG_T, rows)
    cur.execute("DELETE FROM %s" % RULE_T)
    rr = []
    for r in rules:
        m = r.get("meta") or {}
        try:
            bc = int(m.get("bc"))
        except (TypeError, ValueError):
            continue
        ts = lambda v: datetime.fromtimestamp(v, timezone.utc).strftime("%Y-%m-%d %H:%M:%S") if v else None
        rr.append((r["id"], bc, str(m.get("type", "")), str(m.get("value", "")), str(m.get("sku", "")), str(m.get("cat", "")),
                   str(m.get("text", "")), str(m.get("by", "")), str(m.get("alloc", "")), str(m.get("store", "")),
                   ts((m.get("created") or 0) / 1000), ts(r.get("exp")), str(m.get("so", "")), str(m.get("allocName", "")),
                   str(m.get("attr", ""))))
    if rr:
        cur.executemany("INSERT INTO %s (RULE_ID, BC, RULE_TYPE, RULE_VALUE, SKU, CATEGORY, REMARK, CREATED_BY, ALLOC_ID,"
                        " STORE, CREATED_AT, EXPIRES_AT, SO_CODE, ALLOC_NAME, RULE_ATTR, SYNCED_AT) VALUES (%%s, %%s, %%s,"
                        " %%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s, %%s, CURRENT_TIMESTAMP())" % RULE_T, rr)
    cur.execute("COMMIT")


STORE_RE = re.compile(r"^[A-Za-z0-9 &().,/'_-]{1,80}$")
FAC_RE = re.compile(r"^[A-Z0-9_-]{1,30}$")


def _picks(allocs):
    """Saved file rows -> (alloc_id, date, bc, store, code, units, facility, line type). Prepack rows count pack units."""
    cutoff = (datetime.now(IST) - timedelta(days=KEEP_DAYS)).strftime("%Y-%m-%d")
    out = []
    for a in allocs:
        m, rows = a.get("meta") or {}, a.get("csv") or []
        d = str(m.get("date", ""))
        if not ID_RE.match(a.get("id", "")) or not DATE_RE.match(d) or d < cutoff or len(rows) < 2:
            continue
        import csv as _csv
        parsed = list(_csv.reader(rows))
        h = {c: i for i, c in enumerate(parsed[0])}
        need = ["BRANCH_CODE", "STORE", "FACILITY", "SKU_CODE", "QTY", "ITEM_TYPE", "PREPACK_DEPTH", "ALLOCATION_TYPE"]
        if any(c not in h for c in need):
            continue
        for r in parsed[1:]:
            try:
                bc, qty = int(r[h["BRANCH_CODE"]]), int(float(r[h["QTY"]]))
                units = qty * int(r[h["PREPACK_DEPTH"]] or 0) if r[h["ITEM_TYPE"]] == "PREPACK" else qty
            except (ValueError, IndexError):
                continue
            store, code, fac, lt = r[h["STORE"]], r[h["SKU_CODE"]].upper(), r[h["FACILITY"]].upper(), r[h["ALLOCATION_TYPE"]].upper()
            if units > 0 and STORE_RE.match(store) and SKU_RE.match(code) and FAC_RE.match(fac) and lt in ("FRESH", "REPLEN"):
                out.append((a["id"], d, bc, store, code, units, fac, lt))
    return out


def _median(v):
    v = sorted(x for x in v if x is not None)
    return None if not v else (v[len(v) // 2] if len(v) % 2 else (v[len(v) // 2 - 1] + v[len(v) // 2]) / 2)


def b2b_match(cur, allocs):
    """-> {asOf, window, verify, a: {alloc_id: {s: summary, r: [[bc, code, units, fac, b2b_qty, b2b_fac, stage, order_off,
    inw_off, order_nos]]}}}. Values are bound as parameters (never formatted into the SQL)."""
    cfg = C.ALLOC_B2B
    out = {"asOf": datetime.now(IST).strftime("%Y-%m-%d"), "window": cfg["window_days"], "verify": cfg["verify_pct"], "a": {}}
    picks = _picks(allocs)
    if not picks:
        return out
    tmpl = (SQL_DIR_() / "alloc_b2b.sql").read_text()
    res = []
    for i in range(0, len(picks), 1500):
        ch = picks[i:i + 1500]
        src = ("(SELECT column1 AS ALLOC_ID, column2 AS ALLOC_DATE, column3 AS BC, column4 AS STORE, column5 AS CODE, "
               "column6 AS UNITS, column7 AS FAC, column8 AS LTYPE FROM VALUES " + ", ".join(["(%s, %s, %s, %s, %s, %s, %s, %s)"] * len(ch)) + ")")
        cur.execute(tmpl.replace("{PICKS}", src).replace("{WINDOW}", str(int(cfg["window_days"]))), tuple(x for t in ch for x in t))
        res += cur.fetchall()
    # keep the orders that carry this allocation: B2B creates one sale order per store x facility, so an order counts when
    # it carries >= 3 rows (and >= a tenth) of that store's rows in the file; a stray order with a row or two of the same
    # store x code is a different (manual) order and does not count as this allocation being placed
    raw, cnt = {}, {}
    for aid, bc, code, units, fac, lt, on, bq, bf, st, oo, io in res:
        raw.setdefault(aid, {}).setdefault((int(bc), code), [int(units), fac or "", []])
        if on:
            raw[aid][(int(bc), code)][2].append((on, int(bq or 0), bf or "", int(st or 1), oo, io))
            cnt.setdefault(aid, {}).setdefault((int(bc), on), set()).add(code)
    by, sos, nsfs = {}, {}, {}
    for aid, picks in raw.items():
        nst, nsf = {}, nsfs.setdefault(aid, {})   # file rows per store, and rows / units per store x facility (one SO per pair)
        for (bc, _), (units, fac, _) in picks.items():
            nst[bc] = nst.get(bc, 0) + 1
            for f_ in fac.split("/"):
                x = nsf.setdefault((bc, f_), [0, 0]); x[0] += 1; x[1] += units
        main = {k for k, cs in cnt.get(aid, {}).items() if len(cs) >= max(3, 0.1 * nst[k[0]]) or len(cs) == nst[k[0]]}
        for (bc, code), (units, fac, ms) in picks.items():
            ms = [m for m in ms if (bc, m[0]) in main]
            for m in ms:            # per sale order: store, facility, rows, units, lowest stage, order / inward day
                o = sos.setdefault(aid, {}).setdefault(m[0], {"bc": bc, "fac": set(), "rows": 0, "qty": 0, "st": 3, "od": None, "inw": None})
                o["fac"].add(m[2]); o["rows"] += 1; o["qty"] += m[1]; o["st"] = min(o["st"], m[3])
                o["od"] = int(m[4]) if o["od"] is None else min(o["od"], int(m[4]))
                if m[5] is not None:
                    o["inw"] = int(m[5]) if o["inw"] is None else max(o["inw"], int(m[5]))
            if not ms:
                by.setdefault(aid, []).append([bc, code, units, fac, 0, "", 0, None, None, ""])
                continue
            inw = [m[5] for m in ms if m[3] == 3]
            st = min(m[3] for m in ms)
            by.setdefault(aid, []).append([bc, code, units, fac, sum(m[1] for m in ms), "/".join(sorted({m[2] for m in ms})), st,
                                           min(int(m[4]) for m in ms), int(max(inw)) if st == 3 and inw else None,
                                           "/".join(sorted({m[0] for m in ms}))[:120]])
    for aid, rows in by.items():
        n, u = len(rows), sum(r[2] for r in rows)
        f = [r for r in rows if r[6] > 0]
        su = {k: sum(r[2] for r in rows if r[6] == k) for k in (0, 1, 2, 3)}
        pct = len(f) / n * 100 if n else 0
        lab = ("inwarded" if su[3] >= u / 2 else "transit" if su[3] + su[2] >= u / 2 else "placed" if u - su[0] >= u / 2 else "none")
        out["a"][aid] = {"s": {"rows": n, "found": len(f), "units": u, "foundUnits": sum(r[2] for r in f), "pct": round(pct, 1),
                               "verified": pct >= cfg["verify_pct"], "qtyExc": sum(1 for r in f if r[4] != r[2]),
                               "facExc": sum(1 for r in f if set(r[5].split("/")) != set(r[3].split("/"))),
                               "stage": su, "label": lab, "full": len(f) == n and all(r[4] == r[2] for r in f),
                               "orderDays": _median([r[7] for r in f]), "inwDays": _median([r[8] for r in f]),
                               "transitDays": _median([r[8] - r[7] for r in f if r[8] is not None and r[7] is not None])},
                         "r": rows,
                         # [order, bc, facility, matched rows, units in SO, stage, order day, inward day, file rows, file units]
                         # file rows / units = the file's rows for this store x facility (the pair the SO is created for)
                         "o": sorted([[k, o["bc"], "/".join(sorted(o["fac"])), o["rows"], o["qty"], o["st"], o["od"],
                                       o["inw"] if o["st"] == 3 else None,
                                       sum(nsfs[aid].get((o["bc"], f_), [0, 0])[0] for f_ in o["fac"]),
                                       sum(nsfs[aid].get((o["bc"], f_), [0, 0])[1] for f_ in o["fac"])]
                                      for k, o in sos.get(aid, {}).items()], key=lambda x: (x[1], x[0]))}
    print("  B2B match: %d allocations, %d rows, %d verified" % (len(out["a"]), len(res), sum(1 for v in out["a"].values() if v["s"]["verified"])))
    return out


def SQL_DIR_():
    from engine.snowflake_io import SQL_DIR
    return SQL_DIR


def _values_src(triples):
    """Inline source for alloc_perf.sql; every value was validated against a strict pattern above."""
    return "(SELECT column1 AS ALLOC_ID, column2 AS ALLOC_DATE, column3 AS BC, column4 AS SKU FROM VALUES %s)" % ", ".join(
        "('%s', '%s', %d, '%s')" % t for t in triples)


def build():
    """-> payload piece {perf: {asOf, a: {alloc_id: [[bc, sku, day_off, units, rev], ...]}}, rules: [...]}"""
    asof = (datetime.now(IST) - timedelta(days=1)).strftime("%Y-%m-%d")
    out = {"perf": {"asOf": asof, "a": {}}, "rules": [], "b2bm": {"a": {}}}
    try:
        allocs, rules = read()
    except Exception as e:
        print("  [warn] saved allocations not read from KV: %s" % e)
        return out
    now = datetime.now(timezone.utc).timestamp()
    out["rules"] = rules                     # expired rules stay listed (marked expired); the engine skips them
    rows = _clean(allocs)
    print("  saved allocations: %d (%d lines) | store rules: %d" % (len({r[0] for r in rows}), len(rows), len(out["rules"])))
    if not rows and not out["rules"]:
        return out
    from engine.snowflake_io import connect
    from engine.config import SQL_PARAMS
    from engine.snowflake_io import SQL_DIR
    ctx = connect()
    try:
        cur = ctx.cursor()
        cur.execute("ALTER SESSION SET TIMEZONE = 'Asia/Kolkata'")      # CURRENT_DATE() = today in IST
        try:
            if os.environ.get("TW_NO_LOG_TABLES"):                     # development: never write test rows to MAPLEMONK
                raise RuntimeError("TW_NO_LOG_TABLES set")
            _mirror(cur, rows, out["rules"])
            srcs = [LOG_T]
        except Exception as e:                                          # no CREATE TABLE / INSERT rights: inline list
            try:
                cur.execute("ROLLBACK")
            except Exception:
                pass
            print("  [warn] log tables not written (%s) - performance from an inline list" % str(e)[:200])
            triples = sorted({(r[0], r[2], r[4], r[5]) for r in rows})
            srcs = [_values_src(triples[i:i + 4000]) for i in range(0, len(triples), 4000)]
        if not rows:
            return out
        tmpl = (SQL_DIR / "alloc_perf.sql").read_text()
        for src in srcs:
            cur.execute(tmpl.format(LOG_SRC=src, **SQL_PARAMS))
            for aid, bc, sku, off, u, rev in cur.fetchall():
                out["perf"]["a"].setdefault(aid, []).append([int(bc), sku, int(off), int(u or 0), int(round(float(rev or 0)))])
        print("  performance rows: %d" % sum(len(v) for v in out["perf"]["a"].values()))
        try:
            out["b2bm"] = b2b_match(cur, allocs)
        except Exception as e:
            print("  [warn] B2B match not computed: %s" % str(e)[:300])
    except Exception as e:
        print("  [warn] allocation performance not computed: %s" % str(e)[:300])
    finally:
        ctx.close()
    return out
