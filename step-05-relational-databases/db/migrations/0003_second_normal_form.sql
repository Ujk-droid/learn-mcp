-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: the table is in 1NF, and every non-key column depends on the
-- WHOLE key, not just part of it. (It only matters when the key has
-- several columns, like ours.)
--
-- staging.order_lines_1nf has the key (org_id, order_ref, product_name).
-- (org_id only says whose data it is; the interesting parts are the order
-- and the product.) Ask of each column: "do I need BOTH the order and the
-- product to know this?"
--
-- - order_date, customer_name, customer_email, customer_city: no. The order
--   alone decides them. They depend on PART of the key (order_ref), so they
--   are repeated on every line of the order.
-- - product_category: no. The product alone decides it (part of the key:
--   product_name). That's why Oat Biscuits could be 'Snacks' on one line and
--   'Biscuits' on another.
-- - quantity: yes. How many of THIS product on THIS order.
-- - unit_price: yes. The price agreed for this product on this order. Green
--   Tea sold at 4.20 before May and 4.50 after, so the product alone doesn't
--   decide it. It stays on the line.
--
-- The fix: move each partly-dependent column to a table keyed by the part it
-- depends on: orders (by order) and products (by product). The order lines
-- keep only what needs the whole key.

-- Facts about an order: one row per order.
CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

-- Facts about a product: one row per product. list_price is the CURRENT
-- catalog price, a fact about the product alone (unlike a line's unit_price).
CREATE TABLE staging.products_2nf (
  org_id           text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  list_price       numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_name)
);

-- What's left on a line needs the whole key. Its two foreign keys point at
-- the tables above, and both include org_id, so a line can only ever point at
-- an order and a product of its OWN company.
CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref)    REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- One row per order. DISTINCT collapses the order's repeated lines into one.
-- If an order's lines disagreed (two dates, say), DISTINCT would keep both,
-- and the primary key would stop the migration rather than guess.
INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf;

-- One row per product. Its lines DO disagree (two categories for Oat
-- Biscuits, two prices for Green Tea), so we need a rule: the most recent sale
-- wins. DISTINCT ON keeps the first row of each product in the ORDER BY
-- order, which is the newest sale.
INSERT INTO staging.products_2nf (org_id, product_name, product_category, list_price)
SELECT DISTINCT ON (org_id, product_name)
       org_id, product_name, product_category, unit_price
FROM staging.order_lines_1nf
ORDER BY org_id, product_name, order_date DESC, order_ref DESC;

-- The lines themselves, now without the order and product details.
INSERT INTO staging.order_lines_2nf (org_id, order_ref, product_name, quantity, unit_price)
SELECT org_id, order_ref, product_name, quantity, unit_price
FROM staging.order_lines_1nf;

-- Check: the same lines, the same revenue as 1NF.
DO $$
DECLARE
  first_nf  numeric;
  second_nf numeric;
BEGIN
  SELECT sum(quantity * unit_price) INTO first_nf  FROM staging.order_lines_1nf;
  SELECT sum(quantity * unit_price) INTO second_nf FROM staging.order_lines_2nf;
  IF second_nf IS DISTINCT FROM first_nf THEN
    RAISE EXCEPTION '2NF changed revenue: % after 1NF, % after 2NF', first_nf, second_nf;
  END IF;
END $$;
