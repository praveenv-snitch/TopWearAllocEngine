-- Cost price per size item code (e.g. 4MSS3690-03-L) for the SO upload's Selling Price. Prepack codes carry 0 here,
-- so a pack is priced on the page as the sum of its sizes.
SELECT UPPER(TRIM(SKU)) AS CODE, MAX(COST_PRICE) AS COST_PRICE
FROM SNITCH_DB.MAPLEMONK.UC_FINAL_ITEM_MASTER
WHERE UPPER(TRIM(SKU)) LIKE '4%' AND COALESCE(COST_PRICE, 0) > 0
GROUP BY 1
