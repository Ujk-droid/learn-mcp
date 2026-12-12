-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value, there are no repeating groups, and
-- every row can be told apart by its own data (a key).
--
-- What breaks it in staging.flat_sales:
-- - product_name: three cells hold several products, e.g.
--   'Green Tea 100 bags x6, Oat Biscuits 300g x10'. That one cell is a
--   repeating group of (product, quantity) pairs.
-- - product_category: 'Beverages, Snacks' on one of those rows, two values in one cell.
-- - unit_price and quantity: empty on those rows, because one cell can't
--   hold a price and a quantity per product.
-- - The key: row_no is just a position in a spreadsheet. The thing a row
--   describes is "this product on this order", so that becomes the key.
--
-- The fix: split each multi-product cell into one row per product, fill in
-- that product's price, and key each row by (company, order, product).
-- The repeated customer and product details are still here: 1NF doesn't
-- remove repetition. 2NF and 3NF do.

-- One row per product per order, every column a single value, nothing empty.
CREATE TABLE staging.order_lines_1nf (
  org_id           text          NOT NULL,
  order_ref        text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer       NOT NULL CHECK (quantity > 0),
  -- A product appears once per order, in one company.
  PRIMARY KEY (org_id, order_ref, product_name)
);

WITH
-- Rows that were already fine: one product, a price and a quantity.
single_product_rows AS (
  SELECT org_id, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, product_category, unit_price, quantity
  FROM staging.flat_sales
  WHERE unit_price IS NOT NULL
),
-- The multi-product cells, cut into one row per item.
-- string_to_table splits 'A x6, B x10' at each ', ' into 'A x6' and 'B x10';
-- regexp_match then reads 'A x6' as name 'A' (m[1]) and quantity '6' (m[2]).
split_items AS (
  SELECT f.org_id, f.order_ref, f.order_date, f.customer_name, f.customer_email, f.customer_city,
         m[1] AS product_name, m[2]::integer AS quantity
  FROM staging.flat_sales AS f
  CROSS JOIN LATERAL string_to_table(f.product_name, ', ') AS item
  CROSS JOIN LATERAL regexp_match(item, '^(.+) x([0-9]+)$') AS m
  WHERE f.unit_price IS NULL
),
-- A split item has no price or category of its own, so take them from the
-- same product's nearest sale by date (the price in force at the time).
split_items_priced AS (
  SELECT s.org_id, s.order_ref, s.order_date, s.customer_name, s.customer_email, s.customer_city,
         s.product_name, nearest.product_category, nearest.unit_price, s.quantity
  FROM split_items AS s
  LEFT JOIN LATERAL (
    SELECT r.product_category, r.unit_price
    FROM single_product_rows AS r
    WHERE r.org_id = s.org_id AND r.product_name = s.product_name
    ORDER BY abs(r.order_date - s.order_date), r.order_ref
    LIMIT 1
  ) AS nearest ON true
),
all_lines AS (
  SELECT * FROM single_product_rows
  UNION ALL
  SELECT * FROM split_items_priced
)
-- One product can now appear twice in an order (SO-1102 has Shampoo inside
-- the cell AND on its own row), so add those quantities together.
-- Price and category are in the GROUP BY on purpose: if the two rows
-- disagreed, we'd get two rows with the same key and the primary key would
-- stop the migration, instead of us silently picking one.
INSERT INTO staging.order_lines_1nf
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT org_id, order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, sum(quantity)
FROM all_lines
GROUP BY org_id, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, product_category, unit_price;

-- Check the move lost nothing: the total units sold must be the same as in
-- the spreadsheet (single rows plus every 'x<number>' inside the messy cells).
-- RAISE EXCEPTION aborts the migration, so the runner rolls it all back.
DO $$
DECLARE
  spreadsheet_units bigint;
  first_nf_units    bigint;
BEGIN
  SELECT (SELECT coalesce(sum(quantity), 0) FROM staging.flat_sales WHERE unit_price IS NOT NULL)
       + (SELECT coalesce(sum((regexp_match(item, ' x([0-9]+)$'))[1]::integer), 0)
            FROM staging.flat_sales
            CROSS JOIN LATERAL string_to_table(product_name, ', ') AS item
           WHERE unit_price IS NULL)
    INTO spreadsheet_units;
  SELECT sum(quantity) INTO first_nf_units FROM staging.order_lines_1nf;
  IF first_nf_units IS DISTINCT FROM spreadsheet_units THEN
    RAISE EXCEPTION '1NF changed the units sold: % in the spreadsheet, % after 1NF', spreadsheet_units, first_nf_units;
  END IF;
END $$;
