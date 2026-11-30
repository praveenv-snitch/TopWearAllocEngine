-- Replen inputs from the Store_Replen pipeline (refreshed daily), one row per store x SKU (Shirts + T-shirts):
--   ROS + 60-day size ratios: SRU_RPL_1_MARCH_26 (own-SKU ROS: since last inward / first 15 days)
--   REMARK: SRU_RPL_2_MARCH_26 replen_remarks -> 1 'replen, high str', 2 'core_sku, replen', 0 'no, low str' / missing
--   EXCL: 1 = EXCLUDE_LIST (store x SKU), 2 = final_discount_skus (non-collection), 0 = not excluded  (replen only)
WITH r1 AS (
    SELECT * FROM SNITCH_DB.MAPLEMONK.SRU_RPL_1_MARCH_26
    WHERE category IN ('Shirts', 'T-Shirts')
    QUALIFY ROW_NUMBER() OVER (PARTITION BY branch_code, UPPER(sku_group) ORDER BY total_sales_60 DESC NULLS LAST) = 1
),
r2 AS (
    SELECT branch_code, UPPER(sku_group) AS sku,
           MAX(CASE replen_remarks WHEN 'core_sku, replen' THEN 2 WHEN 'replen, high str' THEN 1 ELSE 0 END) AS remark,
           MAX(avg_sku_sell_thru) AS sku_str, MAX(avg_store_cat_sell_thru) AS cat_str
    FROM SNITCH_DB.MAPLEMONK.SRU_RPL_2_MARCH_26
    GROUP BY 1, 2
),
ex AS (
    SELECT DISTINCT TRY_TO_NUMBER("Branch code") AS branch_code, UPPER("SKU GROUP") AS sku
    FROM SNITCH_DB.MAPLEMONK.EXCLUDE_LIST
),
fd AS (
    SELECT DISTINCT UPPER("SKU Group") AS sku
    FROM SNITCH_DB.MAPLEMONK.FINAL_DISCOUNT_SKUS_SHEET1
    WHERE UPPER(category) NOT LIKE '%COLLECTION%'
)
SELECT r1.branch_code AS BC, UPPER(r1.sku_group) AS SKU,
       COALESCE(r1.ros, 0) AS ROS,
       ARRAY_CONSTRUCT(COALESCE(r1.ratio_xs_60, 0), COALESCE(r1.ratio_s_60, 0), COALESCE(r1.ratio_m_60, 0), COALESCE(r1.ratio_l_60, 0),
                       COALESCE(r1.ratio_xl_60, 0), COALESCE(r1.ratio_xxl_60, 0), COALESCE(r1.ratio_3xl_60, 0), COALESCE(r1.ratio_4xl_60, 0),
                       COALESCE(r1.ratio_5xl_60, 0), COALESCE(r1.ratio_6xl_60, 0)) AS RATIO,
       COALESCE(r2.remark, 0) AS REMARK, r2.sku_str AS SKU_STR, r2.cat_str AS CAT_STR,
       CASE WHEN ex.sku IS NOT NULL THEN 1 WHEN fd.sku IS NOT NULL THEN 2 ELSE 0 END AS EXCL
FROM r1
LEFT JOIN r2 ON r2.branch_code = r1.branch_code AND r2.sku = UPPER(r1.sku_group)
LEFT JOIN ex ON ex.branch_code = r1.branch_code AND ex.sku = UPPER(r1.sku_group)
LEFT JOIN fd ON fd.sku = UPPER(r1.sku_group)
