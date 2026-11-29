-- The three anomalies of the flat sales spreadsheet (staging.flat_sales).
-- Run with: npm run db:query -- db/queries/flat-sales-anomalies.sql
--
-- Read-only, except the insert and delete demos, which run inside
-- BEGIN ... ROLLBACK so nothing they change is kept.

-- 0. What we are looking at: rows, orders, customers, products, and messy cells.
SELECT count(*)                                 AS spreadsheet_rows,
       count(DISTINCT order_ref)                AS orders,
       count(DISTINCT customer_email)           AS customers,
       count(DISTINCT product_name)
         FILTER (WHERE unit_price IS NOT NULL)  AS products,
       count(*) FILTER (WHERE unit_price IS NULL) AS cells_with_several_products
FROM staging.flat_sales
WHERE org_id = 'demo';

-- 1. UPDATE ANOMALY. One fact stored on many rows drifts apart when only some
-- rows get changed. Customers whose name or city differs between their rows:
SELECT customer_email,
       array_agg(DISTINCT customer_name) AS names_on_file,
       array_agg(DISTINCT customer_city) AS cities_on_file,
       count(*)                          AS rows_repeating_these_facts
FROM staging.flat_sales
WHERE org_id = 'demo'
GROUP BY customer_email
HAVING count(DISTINCT customer_name) > 1 OR count(DISTINCT customer_city) > 1;

-- 1b. The same for products: one product filed under two categories.
SELECT product_name,
       array_agg(DISTINCT product_category) AS categories_on_file,
       count(*)                             AS rows_repeating_this_fact
FROM staging.flat_sales
WHERE org_id = 'demo' AND unit_price IS NOT NULL
GROUP BY product_name
HAVING count(DISTINCT product_category) > 1;

-- 2. INSERT ANOMALY. We can't record a new product until someone buys it.
-- The only way in is a fake order line with no order and no customer.
BEGIN;

INSERT INTO staging.flat_sales (org_id, row_no, product_name, product_category, unit_price)
VALUES ('demo', 299, 'Coconut Water 1L', 'Beverages', 2.95);

-- Every count of order lines now includes a line that is not a sale.
SELECT count(*)                                 AS order_lines,
       count(*) FILTER (WHERE order_ref IS NULL) AS lines_with_no_order
FROM staging.flat_sales
WHERE org_id = 'demo';

ROLLBACK;

-- 3. DELETE ANOMALY. Deleting an order also deletes facts that are not
-- about the order: the only record of a product, or of a customer.
BEGIN;

-- Order SO-1064 is the only sale of Beeswax Candles. Cancel it:
DELETE FROM staging.flat_sales WHERE org_id = 'demo' AND order_ref = 'SO-1064';

-- Order SO-1031 is Riverside Pharmacy's only order. Cancel it too:
DELETE FROM staging.flat_sales WHERE org_id = 'demo' AND order_ref = 'SO-1031';

-- What do we still know about that product and that customer?
SELECT (SELECT count(*) FROM staging.flat_sales
         WHERE org_id = 'demo' AND product_name LIKE 'Beeswax Candles%')       AS rows_about_beeswax_candles,
       (SELECT count(*) FROM staging.flat_sales
         WHERE org_id = 'demo' AND customer_email = 'orders@riversidepharmacy.example.com') AS rows_about_riverside_pharmacy;

ROLLBACK;

-- 4. After the rollbacks, the table is exactly as it started.
SELECT count(*) AS spreadsheet_rows FROM staging.flat_sales WHERE org_id = 'demo';
