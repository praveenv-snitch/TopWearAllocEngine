-- Saved allocations vs B2B orders: was each row of the saved file ordered, shipped and inwarded?
-- PICKS (below) = saved file rows (ALLOC_ID, ALLOC_DATE, BC, STORE, CODE, UNITS, FAC, LTYPE) aggregated per allocation x store x code.
-- A B2B row matches when: same store (FINAL_STORE), same SKU code (size code or prepack code), same type
-- (FRESH = FRESH, REPLEN = RPL; other / blank TYPE matches either), origin WH-STORE or blank, ordered on / after the allocation date
-- and within {WINDOW} days of it. Quantity and facility may differ (reported as exceptions, not used to match).
-- STAGE per B2B row: 3 inwarded (FINAL_STATUS INWARDED + inward date), 2 in transit (picked up / in transit / out for
-- delivery / delivered, or dispatched and pending delivery / inward), 1 placed (any other status, e.g. WH_PENDING).
WITH p AS (
    SELECT ALLOC_ID, ALLOC_DATE::DATE AS ALLOC_DATE, BC::NUMBER AS BC, UPPER(TRIM(STORE)) AS STORE, UPPER(CODE) AS CODE,
           SUM(UNITS) AS UNITS, LISTAGG(DISTINCT FAC, '/') WITHIN GROUP (ORDER BY FAC) AS FAC, MAX(LTYPE) AS LTYPE
    FROM {PICKS}
    GROUP BY 1, 2, 3, 4, 5
), b0 AS (
    SELECT UPPER(TRIM(FINAL_STORE)) AS STORE, UPPER(TRIM(SKU)) AS CODE, UPPER(COALESCE(TYPE, '')) AS TYPE, WAREHOUSE_NAME AS FAC,
           ORDER_DATE, COALESCE(ORDER_NAME, ORDER_NO) AS ORDER_NO, COALESCE(QTY, 0) AS QTY, STATUS, FINAL_STATUS, INWARDED_DATE,
           MAX(INWARDED_DATE) OVER (PARTITION BY COALESCE(ORDER_NAME, ORDER_NO), UPPER(TRIM(FINAL_STORE))) AS ORDER_INW
    FROM SNITCH_DB.MAPLEMONK.B2B_JOURNEY
    WHERE UPPER(COALESCE(TYPE, '')) NOT IN ('QCOM', 'SALE') AND COALESCE(ORIGIN, 'WH-STORE') = 'WH-STORE'
      AND ORDER_DATE >= (SELECT MIN(ALLOC_DATE) FROM p)
), b AS (
    -- TYPE is FRESH / RPL on most orders but '0', blank or OTHER on some (franchise) orders: those match either type.
    -- Prepack rows carry no STATUS and no INWARDED_DATE: their stage comes from FINAL_STATUS and the inward date from
    -- the loose rows of the same order. Inwarded = FINAL_STATUS INWARDED with an inward date (own or the order's).
    SELECT STORE, CODE, TYPE, FAC, ORDER_DATE, ORDER_NO, QTY,
           IFF(FINAL_STATUS = 'INWARDED', COALESCE(INWARDED_DATE, ORDER_INW), NULL) AS INWARDED_DATE,
           CASE WHEN FINAL_STATUS = 'INWARDED' AND COALESCE(INWARDED_DATE, ORDER_INW) IS NOT NULL
                     AND (STATUS IS NULL OR STATUS IN ('DELIVERED', 'INFORECEIVED', 'INTRANSIT')) THEN 3
                WHEN STATUS IN ('PICKEDUP', 'INTRANSIT', 'OUTFORDELIVERY', 'DELIVERED') THEN 2
                WHEN STATUS IS NULL AND FINAL_STATUS IN ('DELIVERY_PENDING', 'INWARD_PENDING') THEN 2
                ELSE 1 END AS STAGE
    FROM b0
)
-- one row per saved row x matching B2B row (none = not ordered); engine/alloc_log.py keeps the orders that carry this
-- allocation (at least a tenth of its rows, at least 3) and rolls up quantity, facility, stage and dates per saved row
SELECT p.ALLOC_ID, p.BC, p.CODE, p.UNITS, p.FAC, p.LTYPE, b.ORDER_NO, b.QTY AS B2B_QTY, b.FAC AS B2B_FAC, b.STAGE,
       DATEDIFF(DAY, p.ALLOC_DATE, b.ORDER_DATE) AS ORDER_OFF,
       IFF(b.STAGE = 3, DATEDIFF(DAY, p.ALLOC_DATE, b.INWARDED_DATE), NULL) AS INW_OFF
FROM p
LEFT JOIN b
  ON b.STORE = p.STORE AND b.CODE = p.CODE AND (b.TYPE = IFF(p.LTYPE = 'REPLEN', 'RPL', 'FRESH') OR b.TYPE NOT IN ('FRESH', 'RPL'))
 AND b.ORDER_DATE >= p.ALLOC_DATE AND b.ORDER_DATE <= DATEADD(DAY, {WINDOW}, p.ALLOC_DATE)
