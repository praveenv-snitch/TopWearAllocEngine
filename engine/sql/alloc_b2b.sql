-- Saved allocations vs B2B orders: was each row of the saved file ordered, shipped and inwarded?
-- PICKS (below) = saved file rows (ALLOC_ID, ALLOC_DATE, BC, STORE, CODE, UNITS, FAC, LTYPE) aggregated per allocation x store x code.
-- A B2B row matches when: same store (FINAL_STORE), same SKU code (size code or prepack code), same type
-- (FRESH = FRESH, REPLEN = RPL), origin WH-STORE (or still blank before dispatch), ordered on / after the allocation date
-- and within {WINDOW} days of it. Quantity and facility may differ (reported as exceptions, not used to match).
-- STAGE per B2B row: 3 inwarded (DELIVERED + FINAL_STATUS INWARDED + inward date, origin WH-STORE),
-- 2 in transit (picked up / in transit / out for delivery / delivered, not yet inwarded), 1 placed (any other status).
WITH p AS (
    SELECT ALLOC_ID, ALLOC_DATE::DATE AS ALLOC_DATE, BC::NUMBER AS BC, UPPER(TRIM(STORE)) AS STORE, UPPER(CODE) AS CODE,
           SUM(UNITS) AS UNITS, LISTAGG(DISTINCT FAC, '/') WITHIN GROUP (ORDER BY FAC) AS FAC, MAX(LTYPE) AS LTYPE
    FROM {PICKS}
    GROUP BY 1, 2, 3, 4, 5
), b AS (
    SELECT UPPER(TRIM(FINAL_STORE)) AS STORE, UPPER(TRIM(SKU)) AS CODE, TYPE, WAREHOUSE_NAME AS FAC, ORDER_DATE, COALESCE(ORDER_NAME, ORDER_NO) AS ORDER_NO,
           COALESCE(QTY, 0) AS QTY, INWARDED_DATE,
           CASE WHEN STATUS = 'DELIVERED' AND FINAL_STATUS = 'INWARDED' AND INWARDED_DATE IS NOT NULL AND ORIGIN = 'WH-STORE' THEN 3
                WHEN STATUS IN ('PICKEDUP', 'INTRANSIT', 'OUTFORDELIVERY', 'DELIVERED') THEN 2
                ELSE 1 END AS STAGE
    FROM SNITCH_DB.MAPLEMONK.B2B_JOURNEY
    WHERE TYPE IN ('FRESH', 'RPL') AND COALESCE(ORIGIN, 'WH-STORE') = 'WH-STORE'
      AND ORDER_DATE >= (SELECT MIN(ALLOC_DATE) FROM p)
)
-- one row per saved row x matching B2B row (none = not ordered); engine/alloc_log.py keeps the orders that carry this
-- allocation (at least a tenth of its rows, at least 3) and rolls up quantity, facility, stage and dates per saved row
SELECT p.ALLOC_ID, p.BC, p.CODE, p.UNITS, p.FAC, p.LTYPE, b.ORDER_NO, b.QTY AS B2B_QTY, b.FAC AS B2B_FAC, b.STAGE,
       DATEDIFF(DAY, p.ALLOC_DATE, b.ORDER_DATE) AS ORDER_OFF,
       IFF(b.STAGE = 3, DATEDIFF(DAY, p.ALLOC_DATE, b.INWARDED_DATE), NULL) AS INW_OFF
FROM p
LEFT JOIN b
  ON b.STORE = p.STORE AND b.CODE = p.CODE AND b.TYPE = IFF(p.LTYPE = 'REPLEN', 'RPL', 'FRESH')
 AND b.ORDER_DATE >= p.ALLOC_DATE AND b.ORDER_DATE <= DATEADD(DAY, {WINDOW}, p.ALLOC_DATE)
