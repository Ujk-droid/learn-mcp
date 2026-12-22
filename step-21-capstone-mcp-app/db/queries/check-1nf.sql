-- 1NF in Stockroom Inventory: one fact per row, one value per cell.
-- Run with: npm run db:query -- db/queries/check-1nf.sql
-- No org filter: every company is shown, with org_id as the first column.

-- One product per row. Incomplete rows and duplicated names inside a company are data bugs.
SELECT p.org_id,
       count(*) AS product_rows,
       count(DISTINCT p.id) AS distinct_product_ids,
       count(DISTINCT p.sku) AS distinct_skus,
       count(*) FILTER (WHERE p.sku IS NULL OR p.name IS NULL) AS incomplete_rows
FROM inventory_products p
GROUP BY p.org_id
ORDER BY p.org_id;

-- A SKU repeated inside one company breaks the UNIQUE (org_id, sku) rule; across companies it is allowed.
SELECT p.org_id, p.sku, count(*) AS rows_with_sku
FROM inventory_products p
GROUP BY p.org_id, p.sku
HAVING count(*) > 1
ORDER BY p.org_id, p.sku;

-- A comma-separated SKU would be a repeating group stuffed in one cell. Expect no rows.
SELECT p.org_id, p.id, p.sku
FROM inventory_products p
WHERE p.sku LIKE '%,%'
ORDER BY p.org_id, p.id;

-- Each stock movement is one signed event with one quantity and one allowed type.
SELECT org_id,
       movement_type,
       count(*) AS movement_rows,
       sum(quantity) AS total_units
FROM stock_movements
GROUP BY org_id, movement_type
ORDER BY org_id, movement_type;

-- A blank movement type would make the on-hand sum ambiguous. Expect no rows.
SELECT org_id, id, movement_type
FROM stock_movements
WHERE movement_type IS NULL OR movement_type = ''
ORDER BY org_id, id;
