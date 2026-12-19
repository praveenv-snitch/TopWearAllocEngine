"""TopWear Allocation Engine build:  Snowflake -> embeddings -> similarity -> demand -> store health -> index.html -> KV.

    python -m engine.build                 # full run (GitHub Actions)
    TW_DEV_DATA=.cache/dev/data.pkl ...    # reuse a pickled Snowflake pull (development)
"""
import base64
import gzip
import json
import os
import pickle
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import pytz

from engine import config as C, demand, embeddings, health, similarity

DATASETS = ["products", "store_sku", "stores", "ideal_mix", "size_sales", "b2b", "fresh_pool", "pp_codes", "fac_stock",
            "replen_inputs", "cat_delta", "so_uc", "so_cost", "so_b2b_max", "hist_sales"]
TEMPLATE = Path(__file__).resolve().parent.parent / "web" / "template.html"
IMG_PREFIX = "https://cdn.shopify.com/s/files/1/0420/7073/7058/files/"


# POC display names: the outlet stores' POC is shown as OUTLET (caps), not the person's name
POC_RENAME = {"SRUSHTI": "OUTLET"}


def _f0(v):
    try:
        v = float(v)
        return 0.0 if v != v else v
    except (TypeError, ValueError):
        return 0.0


SO_UC_COLS = ["STORE CODE", "Store Name", "Short Name", "CHANNEL", "EMAIL ID", "COMPANY NAME", "ACC CODE", "DISCOUNTCODE",
              "Shipping Address Name", "Shipping Address Line 2", "Shipping Address City", "Shipping Address State",
              "Shipping Address Country", "Shipping Address Pincode", "Shipping Address Phone", "Billing Address Id",
              "Billing Address Name", "Billing Address Line 1", "Billing Address Line 2", "Billing Address City",
              "Billing Address State", "Billing Address Pincode", "Billing Address Phone"]
SO_SIZE_CODE = {"3XL": "XXXL"}          # size suffix of item codes, as SKU_SIZE on the page


HIST_GRPS = ["SHIRTS", "T-SHIRTS", "BRAND"]


def _hist(d, bcs):
    """Sales history for Store Health: weeks (oldest first) and per store BC one flat list
    [S7 x grp x week ..., INV x grp x week ..., OPT x grp x week ...] (grp in HIST_GRPS order)."""
    h = d.get("hist_sales", pd.DataFrame())
    if not len(h):
        return {"wk": [], "grp": HIST_GRPS, "by": {}}
    h = h.copy()
    h["WK"] = pd.to_datetime(h["WK"]).dt.strftime("%Y-%m-%d")
    wks = sorted(h["WK"].unique())
    wi, gi, nw, ng = {w: i for i, w in enumerate(wks)}, {g: i for i, g in enumerate(HIST_GRPS)}, len(wks), len(HIST_GRPS)
    by = {}
    for r in h.itertuples():
        try:
            bc = int(float(r.BC))
        except (TypeError, ValueError):
            continue
        if bc not in bcs or r.GRP not in gi:
            continue
        a = by.setdefault(bc, [0] * (3 * ng * nw))
        j = gi[r.GRP] * nw + wi[r.WK]
        a[j], a[ng * nw + j], a[2 * ng * nw + j] = int(_f0(r.S7)), int(_f0(r.INV)), int(_f0(r.OPT))
    return {"wk": wks, "grp": HIST_GRPS, "by": {str(k): v for k, v in by.items()}}


def _so_ref(d, sku_groups, bcs, in_wh):
    """Download SO inputs: UC store rows (in-scope stores), cost price per SKU x size slot, B2B max SO number."""
    uc = {}
    for r in d.get("so_uc", pd.DataFrame()).to_dict("records"):
        try:
            bc = int(float(_s(r.get("STORE CODE"))))
        except ValueError:
            continue
        if bc in bcs and bc not in uc:
            uc[bc] = {c: _s(r.get(c)).strip() for c in SO_UC_COLS}
    cm = {str(r.CODE): float(r.COST_PRICE) for r in d.get("so_cost", pd.DataFrame(columns=["CODE", "COST_PRICE"])).itertuples()}
    # sparse uint16 rows [SKU index, cost per size slot x 10] for SKUs with WH stock (whole rupees, all < 65,535)
    rows = []
    for k, g in enumerate(sku_groups):
        if g not in in_wh:
            continue
        c = [min(65535, round(cm.get(f"{g}-{SO_SIZE_CODE.get(z, z)}".upper(), 0.0))) for z in C.SIZES]
        if any(c):
            rows.append([k] + c)
    cost = base64.b64encode(np.array(rows, dtype="<u2").reshape(-1, 11).tobytes()).decode()
    mx = d.get("so_b2b_max", pd.DataFrame())
    b2b = int(_f0(mx.iloc[0, 0])) if len(mx) else 0
    return {"uc": uc, "cost": cost, "b2bMax": b2b}


def _poc(v):
    return POC_RENAME.get((v or "").strip().upper(), v) or "Unknown"


ASSETS = TEMPLATE.parent / "assets"
# browser-tab icon used when web/assets/favicon.png is missing (t-shirt outline)
FAVICON_FALLBACK = ("data:image/svg+xml," + "%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cpath d='M22 6l-16 9 7 12 6-3v34h26V24l6 3 7-12-16-9c-1 5-5 8-10 8s-9-3-10-8z' fill='%23111827'/%3E%3C/svg%3E")


def _data_uri(path):
    import base64
    mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon"}[path.suffix.lower()]
    return f"data:{mime};base64," + base64.b64encode(path.read_bytes()).decode()


def _asset(stem):
    # web/assets (also accepts the web/assests spelling used in the repo)
    for d in (ASSETS, TEMPLATE.parent / "assests"):
        for ext in (".png", ".svg", ".jpg", ".jpeg", ".ico"):
            if (d / (stem + ext)).exists():
                return d / (stem + ext)
    return None


def _logo_uri(path):
    """Crop the empty border around the wordmark and scale to header height, so a square logo file is not tiny."""
    if path.suffix.lower() == ".svg":
        return _data_uri(path)
    try:
        import base64, io
        from PIL import Image, ImageOps
        im = Image.open(path).convert("RGB")
        # bounding box of anything brighter than the background (logo is white on black)
        box = ImageOps.grayscale(im).point(lambda v: 255 if v > 60 else 0).getbbox()
        if box:
            pad = max(4, (box[3] - box[1]) // 6)
            im = im.crop((max(box[0] - pad, 0), max(box[1] - pad, 0), min(box[2] + pad, im.width), min(box[3] + pad, im.height)))
        h = 56                                  # 2x the 28px display height, sharp on retina
        im = im.resize((max(1, round(im.width * h / im.height)), h), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "PNG", optimize=True)
        return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception as e:                      # never fail the build over a logo
        print(f"  logo crop skipped ({e}); embedding as is")
        return _data_uri(path)


def _brand(html):
    """Embed web/assets/favicon.* as the tab icon and web/assets/snitch_logo.* as the header logo (fallbacks if absent)."""
    fav = _asset("favicon")
    html = html.replace("__FAVICON__", _data_uri(fav) if fav else FAVICON_FALLBACK, 1)
    logo = _asset("snitch_logo")
    if logo:
        i, j = html.index("<!--LOGO-->"), html.index("<!--/LOGO-->") + len("<!--/LOGO-->")
        html = html[:i] + f'<span class="logo" title="Snitch"><img src="{_logo_uri(logo)}" alt="SNITCH"></span>' + html[j:]
    return html


def _s(v):
    return "" if v is None or (isinstance(v, float) and np.isnan(v)) or str(v) in ("None", "nan", "NaT") else str(v)


def _i(v):
    try:
        return 0 if v is None or pd.isna(v) else int(round(float(v)))
    except (TypeError, ValueError):
        return 0


def _d(v):
    """date -> 'YYYY-MM-DD' or ''."""
    t = pd.to_datetime(v, errors="coerce")
    return "" if pd.isna(t) else t.strftime("%Y-%m-%d")


def _arr(v):
    if isinstance(v, str):
        v = json.loads(v)
    if not isinstance(v, (list, tuple, np.ndarray)):      # NULL -> None / NaN
        v = [0] * 10
    return [_i(x) for x in v][:10]


def _numeric(d):
    """Snowflake NUMBER columns can arrive as decimal.Decimal objects -> float."""
    from decimal import Decimal
    for df in d.values():
        for c in df.columns:
            if df[c].dtype == object and df[c].map(lambda v: isinstance(v, Decimal)).any():
                df[c] = pd.to_numeric(df[c], errors="coerce")
    return d


def load():
    dev = os.environ.get("TW_DEV_DATA")
    if dev and os.path.exists(dev):
        print("Using cached Snowflake pull", dev)
        return _numeric(pickle.load(open(dev, "rb")))
    from engine.snowflake_io import fetch_all
    print("Fetching from Snowflake...")
    d = fetch_all(DATASETS)
    if dev:
        os.makedirs(os.path.dirname(dev), exist_ok=True)
        pickle.dump(d, open(dev, "wb"))
    return _numeric(d)


def prepare_products(p):
    p = p.drop_duplicates("SKU").reset_index(drop=True)
    p = p[~p["SKU"].fillna("").str.upper().str.startswith(tuple(C.PLUS_EXCL_PREFIXES))].reset_index(drop=True)   # plus size out
    p["MIX_KEY"] = [C.mix_key(c, co, de, st) for c, co, de, st in zip(p["CATEGORY"], p["COLLAR_NEW"], p["DESIGNS"], p["STYLE"])]
    p["COLOUR"] = p["COLOR"].map(health.colour_name)
    p["PRICE_BAND"] = p["MRP"].map(lambda m: C.price_band(float(m or 0)))
    # ASP = 90-day offline revenue / units; no offline sale in 90 days -> current selling price, else MRP
    rev = pd.to_numeric(p.get("OFFLINE_REV90", 0), errors="coerce").fillna(0)
    u90 = pd.to_numeric(p["OFFLINE_L90"], errors="coerce").fillna(0)
    sp = pd.to_numeric(p["SELLING_PRICE"], errors="coerce").fillna(0)
    mrp = pd.to_numeric(p["MRP"], errors="coerce").fillna(0)
    p["ASP"] = np.where((u90 > 0) & (rev > 0), rev / u90.where(u90 > 0, 1), np.where(sp > 0, sp, mrp))
    p["ASP_BAND"] = p["ASP"].map(lambda m: C.price_band(float(m or 0)))
    p["SLEEVE"] = p["SLEEVE_TYPE"].map(lambda v: C.txt(v).strip().title() or "Unknown").replace({"None": "Unknown", "Nan": "Unknown"})
    today = pd.Timestamp.today().normalize()
    first = pd.to_datetime(p["FIRST_OFFLINE_SALE"], errors="coerce")
    p["AGE_TAG"] = np.where(p["OFFLINE_UNITS"] <= 0, 0,
                            np.where((today - first).dt.days <= C.NEW_SKU_DAYS, 1, 2))   # 0 new, 1 recent, 2 old
    return p


def main():
    t0 = time.time()
    d = load()
    prods = prepare_products(d["products"])
    store_sku, stores = d["store_sku"], d["stores"]
    store_sku = store_sku[~store_sku["SKU"].fillna("").str.upper().str.startswith(tuple(C.PLUS_EXCL_PREFIXES))]
    stores = stores[stores["CATEGORY"].isin(C.CATEGORIES)
                    & ~stores["STORE_NAME"].fillna("").str.upper().str.contains("WAREHOUSE|TEST|DUMMY")]
    # stores need a base stock and a mapped cluster to be planned (e.g. SNITCH - MAPLE - MYSURU has neither cluster)
    base_ok = pd.to_numeric(stores["BASE_STOCK"], errors="coerce").fillna(0) > 0
    clus_ok = stores["CLUSTER"].fillna("").astype(str).str.strip().str.upper().replace({"NONE": "", "NAN": "", "UNMAPPED": ""}) != ""
    dropped = stores.loc[~(base_ok & clus_ok), "STORE_NAME"].drop_duplicates().tolist()
    stores = stores[base_ok & clus_ok].reset_index(drop=True)
    # one spelling per cluster: sources mix "HARYANA" / "Haryana" -> merge case-insensitively, keep the most common spelling
    key = stores["CLUSTER"].astype(str).str.strip()
    canon = key.groupby(key.str.upper()).agg(lambda v: v.value_counts().index[0])
    stores["CLUSTER"] = key.str.upper().map(canon)
    print("  stores left out (no base stock / unmapped cluster): %d %s" % (len(dropped), dropped[:8]))
    print("products %d | store-sku %d | stores %d" % (len(prods), len(store_sku), stores["BC"].nunique()))

    print("Embedding images...")
    emb_skus, vecs = embeddings.embed(prods)
    print("Similarity search...")
    nbrs, calib, alt_nbrs = similarity.search(prods, emb_skus, vecs)

    print("Store health...")
    hl, palette = health.build(stores, store_sku, prods, d["ideal_mix"], d["size_sales"])

    # ---- index tables
    store_rows = stores.drop_duplicates("BC").sort_values("BC").reset_index(drop=True)
    st_bc = [int(b) for b in store_rows["BC"]]
    st_idx = {b: i for i, b in enumerate(st_bc)}
    name_to_si = {str(n).upper().strip(): i for i, n in enumerate(store_rows["STORE_NAME"])}
    cats = list(C.CATEGORIES)
    ci = {c: i for i, c in enumerate(cats)}
    sku_list = prods["SKU"].tolist()
    ki = {s: i for i, s in enumerate(sku_list)}

    # ---- demand projection targets: WH stock, never sold offline, or recently inwarded
    wh_tot = prods["WH_N"].fillna(0) + prods["WH_S"].fillna(0)
    recent_inw = pd.to_datetime(prods["WH_LIVE_DATE"], errors="coerce") >= pd.Timestamp.today() - pd.Timedelta(days=60)
    fp = d.get("fresh_pool", pd.DataFrame(columns=["SKU"]))
    in_pool = prods["SKU"].isin(set(fp["SKU"]))
    tmask = ((wh_tot > 0) | (prods["AGE_TAG"] == 0) | recent_inw | in_pool) & prods["SKU"].isin(nbrs)
    targets = prods.loc[tmask, "SKU"].tolist()
    print("Demand projection for %d SKUs x %d stores..." % (len(targets), len(st_bc)))
    proj, evid, _, _ = demand.build(prods, store_sku, st_bc, nbrs, targets,
                                 dict(zip(store_rows["BC"].astype(int), store_rows["CLUSTER"])))
    proj_row = {s: i for i, s in enumerate(targets)}
    # evidence -> 2 bits: 0 none, 1 = 1-2 neighbours, 2 = 3+ neighbours, 3 = own history
    ev = np.where(evid >= 100, 3, np.where(evid >= 3, 2, np.where(evid >= 1, 1, 0))).astype(np.uint8)
    ev = np.pad(ev, ((0, 0), (0, (-ev.shape[1]) % 4)))
    ev_packed = (ev[:, 0::4] | (ev[:, 1::4] << 2) | (ev[:, 2::4] << 4) | (ev[:, 3::4] << 6)).astype(np.uint8)

    # ---- in-transit from B2B (store name -> index)
    b2b = d["b2b"]
    transit = {}
    sent = {}
    sent_qty = {}                        # (si, k) -> [units sent in 60 days, days since last inward + 1 (0 = not yet)]
    today = pd.Timestamp(datetime.now(pytz.timezone("Asia/Kolkata")).date())
    for r in b2b.itertuples():
        si = name_to_si.get(str(r.STORE).upper().strip())
        if si is None or r.SKU not in ki:
            continue
        if r.IN_TRANSIT:
            transit[(si, ki[r.SKU])] = _i(r.IN_TRANSIT)
        sent.setdefault(r.SKU, set()).add(si)
        li = pd.to_datetime(r.LAST_INWARD, errors="coerce")
        sent_qty[(si, ki[r.SKU])] = [_i(r.QTY), int((today - li).days) + 1 if pd.notna(li) else 0]

    # ---- payload
    mix_keys = {c: sorted(set(prods.loc[prods["CATEGORY"] == c, "MIX_KEY"]) |
                          {k for (bc, cc), h in hl.items() if cc == c for k in h["mix"]}) for c in cats}
    bands = [b[2] for b in C.PRICE_BANDS]
    soft = C.SIM["soft_attrs"]
    words = {}                                   # string dictionary: repeated attribute values -> ints

    def w(v):
        v = _s(v)
        if v not in words:
            words[v] = len(words)
        return words[v]

    skus = []
    for r in prods.itertuples():
        img = _s(r.IMAGE_URL)
        cogs, mrp = float(r.COGS or 0) if r.COGS == r.COGS else 0, float(r.MRP or 0) if r.MRP == r.MRP else 0
        skus.append([
            r.SKU, ci[r.CATEGORY], _s(r.PRODUCT_NAME), img[len(IMG_PREFIX):] if img.startswith(IMG_PREFIX) else img,
            w(r.COLLAR_NEW), w(r.FIT), w(r.MATERIAL_NEW), w(r.SLEEVE_TYPE), w(r.DESIGNS), w(r.PRINT_DESIGN),
            w(r.COLOUR), w(r.STYLE), w(r.OCCASSION_NEW),
            _i(mrp), _i(r.SELLING_PRICE), _i(mrp - cogs) if cogs else -1,
            _d(r.FINAL_LIVE_DATE), _s(r.STATUS)[:1],
            _i(r.WH_N), _i(r.WH_S), _arr(r.WH_N_SZ), _arr(r.WH_S_SZ),
            int(r.AGE_TAG), _i(r.OFFLINE_UNITS), _i(r.OFFLINE_STORES),
            round(float(r.OFFLINE_RETURNS) / r.OFFLINE_UNITS, 3) if r.OFFLINE_UNITS else 0,
            round(float(r.ONLINE_ROS or 0), 2), w(r.MIX_KEY), w(r.PRICE_BAND),
            _d(r.WH_LIVE_DATE) or _d(r.FIRST_WH_INWARD), 1 if _s(r.OFFLINE_ALLOCATED_STATUS) == "Offline Allocated" else 0,
            _d(r.FIRST_OFFLINE_SALE), proj_row.get(r.SKU, -1), len(sent.get(r.SKU, ())),
            w(r.CLOSURE), w(r.POCKET), w(r.SKU_CLASS),
            _i(r.OFFLINE_L30), _i(r.OFFLINE_L90), int(r.IS_NRC), _i(r.CUT_STORES), _i(r.WH_SIZE_SETS),
            _i(r.PP_DEPTH), _i(r.PP_N), _i(r.PP_S), _i(r.ASP), w(r.ASP_BAND), w(r.SLEEVE)])     # 45 ASP, 46 ASP band, 47 sleeve

    NB_W = C.SIM["top_k"]

    def nb_rows(src):
        """Neighbours as a flat uint16 array: per SKU NB_W slots x [k+1 (0 = empty), visual*1000, boost*1000,
        code low 16 bits, code high 16 bits]; code = tier | obvious<<3 | designs<<4 | print<<5 | soft-mask<<6."""
        a = np.zeros((len(sku_list), NB_W, 5), np.uint16)
        for i, s in enumerate(sku_list):
            n = 0
            for (cs, final, vis, tier, boost, matched, obv, dm, pm) in src.get(s, []):
                if cs not in ki or n >= NB_W:
                    continue
                code = tier | (obv << 3) | (dm << 4) | (pm << 5) | (sum(1 << soft.index(x) for x in matched) << 6)
                a[i, n] = (ki[cs] + 1, max(int(round(vis * 1000)), 0), int(round(boost * 1000)), code & 0xFFFF, code >> 16)
                n += 1
        return base64.b64encode(a.tobytes()).decode()

    nb_out, nb_vis, nb_meta = nb_rows(nbrs), nb_rows(alt_nbrs["visual"]), nb_rows(alt_nbrs["meta"])

    # store x SKU facts used by the SKU page: one STR everywhere = sales in the period / inventory at the start of the
    # period (STR_NUM = L30, STR_DEN = opening inventory 30 days ago; INV + L30 when the opening is not recorded)
    ssk = store_sku[store_sku["BC"].isin(st_idx) & store_sku["SKU"].isin(ki)]
    fact = {(st_idx[int(r.BC)], ki[r.SKU]): r for r in ssk.itertuples()}
    g = ssk.groupby("SKU")[["STR_NUM", "STR_DEN"]].sum()
    sku_str = np.zeros(len(ki), np.uint16)
    for sku, r in g.iterrows():
        if r.STR_DEN > 0:
            sku_str[ki[sku]] = min(int(round(r.STR_NUM / r.STR_DEN * 1000)), 65535)
    sku_str_b64 = base64.b64encode(sku_str.tobytes()).decode()
    # stores each SKU was sent to via B2B in 60 days: [k, si, sent units, inward days + 1, inv, jit, l7, l30, opening, ros x 1000]
    srows = []
    for (si, k), (q, inw) in sent_qty.items():
        f = fact.get((si, k))
        srows.append([k, si, q, inw] + ([_i(f.INV), _i(f.JIT), _i(f.L7), _i(f.L30), _i(f.STR_DEN), _i(f.ROS * 1000)] if f is not None else [0] * 6))
    sent_b64 = base64.b64encode(np.clip(np.array(srows, np.int64).reshape(-1, 10), 0, 65535).astype(np.uint16).tobytes()).decode()

    stock = []          # current store stock of in-scope SKUs (packed to uint16 below)
    ss = store_sku[(store_sku["INV"] + store_sku["JIT"] > 0) & store_sku["BC"].isin(st_idx) & store_sku["SKU"].isin(ki)]
    for r in ss.itertuples():
        si, k = st_idx[int(r.BC)], ki[r.SKU]
        sz = _arr(r.SZ)
        stock.append([si, k, _i(r.INV + r.JIT), _i(r.L30), _i(r.ROS * 1000), _i(r.AGE_DAYS), int(r.IS_CUT),
                      transit.get((si, k), 0), _i(r.LAST_SALE_DAYS) if r.LAST_SALE_DAYS == r.LAST_SALE_DAYS else -1,
                      sz if any(sz) else 0, _i(r.STR_DEN)])   # size stock (incl. JIT) for replen sizing; opening inventory (STR)

    # [si, k, stock, l30, ros*1000, age, cut, transit, lastSale+1 (0 = never), sz x10] as uint16 (clipped)
    st_arr = np.zeros((len(stock), 20), np.int64)
    for j, r in enumerate(stock):
        st_arr[j, :9] = r[:8] + [r[8] + 1]
        if r[9]:
            st_arr[j, 9:19] = r[9]
        st_arr[j, 19] = r[10]
    stock_b64 = base64.b64encode(np.clip(st_arr, 0, 65535).astype(np.uint16).tobytes()).decode()

    # ---- fresh pool (AV_MASTER_HTMBASE, store_avail.py) + prepack serial codes on hand
    #  codes[k] = {depth: [north codes, south codes]}; a serial code is one sealed pack and is used once
    codes = {}
    for r in d.get("pp_codes", pd.DataFrame(columns=["SKU"])).itertuples():
        k = ki.get(r.SKU)
        if k is None or not _i(r.DEPTH):
            continue
        z = 0 if r.ZONE == "NORTH" else 1
        codes.setdefault(k, {}).setdefault(str(_i(r.DEPTH)), [[], []])[z].append(r.CODE)
    for v in codes.values():
        for lst in v.values():
            lst[0].sort(), lst[1].sort()
    #  pool[k] = [status word, [fso N, fso S], [sizes N], [sizes S], depth, [packs N, packs S]]; packs = min(sets, codes)
    pool = {}
    for r in fp.itertuples():
        k = ki.get(r.SKU)
        if k is None:
            continue
        z = 0 if r.ZONE == "NORTH" else 1
        e = pool.setdefault(k, [w(r.ALLOCATION_STATUS), [0, 0], [0] * 10, [0] * 10, 0, [0, 0]])
        e[1][z] = _i(r.FSO)
        e[1 + 1 + z] = [_i(getattr(r, c)) for c in ("XS", "S", "M", "L", "XL", "XXL", "XL3", "XL4", "XL5", "XL6")]
        dp = _i(r.PP_DEPTH)
        if dp and _i(r.PP_SETS):
            e[4] = e[4] or dp
            if e[4] == dp:
                e[5][z] = min(_i(r.PP_SETS), len(codes.get(k, {}).get(str(dp), [[], []])[z]))
    print("  fresh pool: %d SKUs in catalogue (%d rows; %d not in METAFIELDS skipped)"
          % (len(pool), len(fp), fp.loc[~fp["SKU"].isin(ki), "SKU"].nunique()))
    # only ship codes that can be used: the fresh-pool depth and the placement (helper) depth
    used = {}
    for k, v in codes.items():
        keep = {str(skus[k][42]), str(pool[k][4]) if k in pool else ""}
        v = {dp: x for dp, x in v.items() if dp in keep}
        if v:
            used[k] = v

    # ---- replen inputs from the Store_Replen pipeline (SRU_RPL_1 own ROS + 60-day size ratios, SRU_RPL_2 remarks,
    #  exclusion / discount lists). Eligible pairs: [si, k, ros*1000] uint16 + 10 size ratios x 250 uint8;
    #  held back: [si, k] uint16 + reason uint8 (1 low sell-through, 2 exclusion list, 3 discount SKU, 4 no own ROS)
    ri = d.get("replen_inputs", pd.DataFrame(columns=["BC", "SKU", "ROS", "RATIO", "REMARK", "EXCL"]))
    rp_ok, rp_rat, rp_no, rp_why = [], [], [], []
    for r in ri.itertuples():
        si, k = st_idx.get(_i(r.BC)), ki.get(str(r.SKU).upper())
        if si is None or k is None:
            continue
        ros = float(r.ROS or 0) if r.ROS == r.ROS else 0.0
        why = 2 if r.EXCL == 1 else 3 if r.EXCL == 2 else 1 if not r.REMARK else 4 if ros <= 0 else 0
        if why:
            rp_no.append((si, k)); rp_why.append(why)
            continue
        rat = r.RATIO if isinstance(r.RATIO, list) else json.loads(r.RATIO or "[]")
        rp_ok.append((si, k, min(int(round(ros * 1000)), 65535), int(r.REMARK)))
        rp_rat.append([min(int(round(float(x or 0) * 250)), 250) for x in (rat + [0] * 10)[:10]])
    b64 = lambda a, t: base64.b64encode(np.asarray(a, t).tobytes()).decode() if len(a) else ""
    replen_pl = {"ok": b64([x[:3] for x in rp_ok], np.uint16), "core": b64([x[3] == 2 for x in rp_ok], np.uint8),
                 "ratio": b64(rp_rat, np.uint8), "no": b64(rp_no, np.uint16), "why": b64(rp_why, np.uint8)}
    print("  replen inputs: %d eligible store x SKU, %d held back" % (len(rp_ok), len(rp_no)))

    # store had the style before but has no stock / JIT now ("repeat" in store_avail.py): [si, k] uint16 pairs
    zr = store_sku[(store_sku["INV"] + store_sku["JIT"] <= 0) & store_sku["BC"].isin(st_idx) & store_sku["SKU"].isin(ki)]
    rep = np.array([[st_idx[int(b)], ki[s_]] for b, s_ in zip(zr["BC"], zr["SKU"])], np.uint16).reshape(-1, 2)
    repeat_b64 = base64.b64encode(rep.tobytes()).decode()

    # facility stock: South has two warehouses (SAPL-WH1 / SAPL-WH2). facStock[k] = {facility: [10 sizes]}; codes on hand
    # in a facility other than the zone default (North SAPL-NORTH-TAURU, South SAPL-WH2) are listed in ppFac.
    fac_stock = {}
    for r in d.get("fac_stock", pd.DataFrame(columns=["SKU"])).itertuples():
        k, slot = ki.get(r.SKU), health.SZ_SLOT.get(str(r.SZ))
        if k is None or slot is None or not str(r.FACILITY).startswith("SAPL-WH"):
            continue
        fac_stock.setdefault(str(k), {}).setdefault(r.FACILITY, [0] * 10)[slot] += _i(r.UNITS)
    pp_fac = {r.CODE: r.FACILITY for r in d.get("pp_codes", pd.DataFrame(columns=["CODE"])).itertuples()
              if getattr(r, "FACILITY", None) and r.FACILITY not in ("SAPL-NORTH-TAURU", "SAPL-WH2")}

    # other apparel categories per store (cat_delta.sql): [category index, ideal mix x10000, sales mix x10000, net after IST]
    ocd = d.get("cat_delta", pd.DataFrame(columns=["BC", "CATEGORY", "IDEAL_MIX", "SALES_MIX", "NET_IST"]))
    oc_names = sorted(ocd["CATEGORY"].dropna().unique().tolist())
    oc_by = {}
    for r in ocd.itertuples():
        if r.BC == r.BC and r.CATEGORY in oc_names:
            oc_by.setdefault(int(r.BC), []).append([oc_names.index(r.CATEGORY), round(_f0(r.IDEAL_MIX) * 10000),
                                                    round(_f0(r.SALES_MIX) * 10000), round(_f0(r.NET_IST))])
    store_out, health_out, other_out = [], [], []
    # only SKUs with WH stock can be on a sale order: cost prices are sent for those alone (page size)
    in_wh = set(prods.loc[(prods["WH_N"].fillna(0) + prods["WH_S"].fillna(0)) > 0, "SKU"])
    so_ref = _so_ref(d, [k[0] for k in skus], set(int(b) for b in store_rows["BC"]), in_wh)
    hist = _hist(d, set(int(b) for b in store_rows["BC"]))
    for i, r in store_rows.iterrows():
        store_out.append([int(r.BC), _s(r.STORE_NAME), _s(r.STORE_TYPE), _s(r.STATE), _s(r.CITY),
                          _s(r.ZONE) or "UNMAPPED", _s(r.CLUSTER) or "UNMAPPED", _s(r.CITY_CLUSTER),
                          _i(r.CARPET_AREA), _i(r.BASE_STOCK), _i(r.MAX_DOI), _i(r.APPAREL_INV),
                          # 12 store base (delta), 13 store inventory, 14 net after JIT, 15 net after IST (all categories)
                          _i(r.S_BASE) or _i(r.BASE_STOCK), _i(r.S_INV), _i(r.S_NET_JIT), _i(r.S_NET_IST),
                          1 if r.S_NET_IST == r.S_NET_IST and r.S_NET_IST is not None else 0,
                          _poc(_s(getattr(r, "POC", "")))])        # 17 cluster POC (STORE_CATEGORY_DELTA)
        health_out.append([hl.get((int(r.BC), c)) for c in cats])
        other_out.append(oc_by.get(int(r.BC), []))

    print("Saved allocations + store rules...")
    from engine import alloc_log
    saved = alloc_log.build()
    payload = {
        "perf": saved["perf"], "rules": saved["rules"], "b2bm": saved.get("b2bm") or {"a": {}},
        "built": datetime.now(pytz.timezone("Asia/Kolkata")).strftime("%d %b %Y, %I:%M %p IST"),
        "fake": embeddings.FAKE, "imgPrefix": IMG_PREFIX, "cats": cats, "sizes": C.SIZES, "soft": soft,
        "tierTag": C.SIM["tier_tag"], "tierMult": C.SIM["tier_mult"], "damp": C.SIM["soft_boost_damping"],
        "calib": calib, "mixKeys": mix_keys, "palette": palette, "bands": bands,
        "weights": C.ALLOC_DEFAULT_WEIGHTS, "alloc": C.ALLOC, "rosMax": demand.ROS_MAX,
        "newDays": C.NEW_SKU_DAYS, "nudgeDays": C.NUDGE_DAYS, "freshDays": C.FRESH_DAYS,
        "words": list(words), "stores": store_out, "health": health_out, "otherCats": other_out, "otherCatNames": oc_names, "so": so_ref, "hist": hist, "skus": skus, "nb": nb_out, "nbVis": nb_vis, "nbMeta": nb_meta, "nbW": NB_W,
        "packs": C.PACKS, "pool": {str(k): v for k, v in pool.items()}, "ppCodes": {str(k): v for k, v in used.items()},
        "fresh": C.FRESH_RUN, "replen": replen_pl, "replenCfg": C.REPLEN, "repeat": repeat_b64, "facStock": fac_stock, "ppFac": pp_fac, "calibPct": C.SIM["calibration_percentile"], "stock": stock_b64, "stockW": 20, "sentRows": sent_b64, "skuStr": sku_str_b64,
        "nStores": len(st_bc),
        "proj": base64.b64encode(demand.pack_uint8(proj)).decode(),
        "evid": base64.b64encode(ev_packed.tobytes()).decode(), "evidW": int(ev_packed.shape[1]),
    }
    data_json = json.dumps(payload, separators=(",", ":"), default=lambda o: o.item() if hasattr(o, "item") else str(o))
    html = TEMPLATE.read_text(encoding="utf-8").replace("__DATA__", data_json.replace("</", "<\\/"))
    html = _brand(html)
    with open(C.OUTPUT_FILE, "w", encoding="utf-8") as f:
        f.write(html)
    print("Built %s (%.1f MB) in %.0fs" % (C.OUTPUT_FILE, len(html) / 1e6, time.time() - t0))
    # Workers KV holds 25 MiB per value: the page is published gzip-compressed (index.html.gz, served as-is by the
    # Worker), so only the compressed size has to stay under the 24 MiB safety limit
    gz = gzip.compress(html.encode("utf-8"), 9)
    print("compressed %.1f MB" % (len(gz) / 1e6))
    if len(gz) > KV_LIMIT:
        raise SystemExit("index.html.gz is %.1f MB - over the 24 MiB safety limit for Workers KV (25 MiB max)." % (len(gz) / 1e6))
    publish(html, gz)


KV_LIMIT = 24 * 1024 * 1024


def publish(html, gz):
    if not (C.CF_ACCOUNT_ID and C.CF_API_TOKEN and C.CF_KV_NAMESPACE_ID):
        print("KV publish skipped (CF_* not set) - %s is a static file you can open/host anywhere" % C.OUTPUT_FILE)
        return
    if embeddings.FAKE:
        raise SystemExit("Refusing to publish: TW_FAKE_EMBED=1 builds use test vectors, not image similarity")
    import requests
    def put(key, body, ctype):
        url = ("https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/values/%s"
               % (C.CF_ACCOUNT_ID.strip(), C.CF_KV_NAMESPACE_ID.strip(), key))
        resp = requests.put(url, data=body, timeout=180,
                            headers={"Authorization": "Bearer " + C.CF_API_TOKEN.strip(), "Content-Type": ctype})
        if resp.status_code != 200 or not resp.json().get("success"):
            raise SystemExit("KV publish failed (%s, %s): %s" % (key, resp.status_code, resp.text[:500]))
    put(C.KV_KEY + ".gz", gz, "application/gzip")          # what the Worker serves
    raw = html.encode("utf-8")
    if len(raw) <= KV_LIMIT:                                # plain copy too while it fits (a Worker not yet redeployed reads it)
        put(C.KV_KEY, raw, "text/html; charset=utf-8")
    else:
        print("[warn] plain index.html (%.1f MB) is over the KV limit: only index.html.gz published - the Worker must be the "
              "version that serves index.html.gz" % (len(raw) / 1e6))
    print("[OK] published to Workers KV - live now")


if __name__ == "__main__":
    main()
