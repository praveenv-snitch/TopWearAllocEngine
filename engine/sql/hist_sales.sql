-- Sales history (Store Health, Global / Cluster views): 26 weekly snapshots of OFFLINE_MASTER_DAILY_REPORT_1, one every
-- 7th day back from the latest date, per store x group. GRP: SHIRTS, T-SHIRTS, BRAND (= every offline category).
-- S7 = units sold in the 7 days to the snapshot, INV = store stock on the snapshot day, OPT = SKUs with stock.
WITH mx AS (SELECT MAX(DATE) d FROM SNITCH_DB.MAPLEMONK.OFFLINE_MASTER_DAILY_REPORT_1),
wk AS (
    SELECT DATEADD(DAY, -7 * SEQ4(), (SELECT d FROM mx)) AS d FROM TABLE(GENERATOR(ROWCOUNT => 26))
),
r AS (
    SELECT o.DATE, TRY_TO_NUMBER(TO_VARCHAR(o.BRANCH_CODE)) bc, UPPER(TRIM(o.NEW_CATEGORY)) cat,
           COALESCE(o.SALES_LAST_7_DAYS, 0) s7, GREATEST(COALESCE(o.INVENTORY, 0), 0) inv
    FROM SNITCH_DB.MAPLEMONK.OFFLINE_MASTER_DAILY_REPORT_1 o
    WHERE o.DATE IN (SELECT d FROM wk)
)
SELECT DATE AS WK, bc AS BC, cat AS GRP, SUM(s7) AS S7, SUM(inv) AS INV, COUNT_IF(inv > 0) AS OPT
FROM r WHERE cat IN ('SHIRTS', 'T-SHIRTS') AND bc IS NOT NULL GROUP BY 1, 2, 3
UNION ALL
SELECT DATE, bc, 'BRAND', SUM(s7), SUM(inv), COUNT_IF(inv > 0)
FROM r WHERE bc IS NOT NULL GROUP BY 1, 2
