-- Facility-level stock (UNICOMMERCE_LIVE_INVENTORY - the freshest WH feed; LIVE_INV_WAREHOUSE_OFFLINE_REPLEN is an older copy of it): the South zone has two warehouses (SAPL-WH1, SAPL-WH2),
-- North is SAPL-NORTH-TAURU. Used to put the exact facility against each row of the allocation download.
SELECT FACILITY,
       UPPER(REGEXP_REPLACE(SKU, '-[^-]+$', ''))          AS SKU,
       UPPER(REGEXP_SUBSTR(SKU, '[^-]+$'))                AS SZ,
       SUM(UNITS_ON_HAND)                                 AS UNITS
FROM (SELECT FACILITY, "Item SkuCode" AS SKU, INVENTORY AS UNITS_ON_HAND FROM SNITCH_DB.MAPLEMONK.UNICOMMERCE_LIVE_INVENTORY)
WHERE UPPER(SKU) NOT LIKE 'PP%' AND COALESCE(UNITS_ON_HAND, 0) > 0 AND {PLUS_EXCL_SKU}
  -- every style the fresh pool can send (the build keeps only SKUs in the catalogue); a style-prefix list here left
  -- e.g. 4MLX styles without facility stock, so their rows were flagged CHECK
GROUP BY 1, 2, 3
