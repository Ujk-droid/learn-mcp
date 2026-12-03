-- 0004: THIRD NORMAL FORM (3NF): the real sales tables.
--
-- The rule: the table is in 2NF, and no non-key column depends on ANOTHER
-- non-key column. Every fact is about the key, the whole key, and nothing
-- but the key.
--
-- What breaks it in the 2NF tables:
-- - staging.orders_2nf: customer_name and customer_city depend on
--   customer_email, which is not the key (order_ref is). The chain is
--   order -> customer -> city. So Harbor Lane's city is repeated on each of
--   its 17 orders, and the copies disagree (Portsmouth, Southampton). Maple
--   Street's name has the same problem.
--   Fix: a customers table, and orders keep only a pointer (customer_id).
-- - staging.products_2nf: product_category is stored as free text on each
--   product. Strictly, 3NF allows that (the category does depend on the
--   product). But a category is a thing of its own that several products
--   share. As text, a typo or a second spelling is a new "category", and a
--   rename means editing every product. So categories get their own table,
--   and products point at one. This is the usual lookup-table pattern that
--   goes with 3NF.
--
-- These are the tables the server's tools read, so they live in the normal
-- `public` schema. Every table:
-- - carries org_id (the company that owns the row, from step 4's sign-in),
-- - has a primary key that starts with org_id,
-- - and every foreign key includes org_id, so no row can ever point at
--   another company's row (book lesson 19.7).
--
-- Ids are made by Postgres (GENERATED ALWAYS AS IDENTITY: 1, 2, 3, ...),
-- and the natural names (email, order_ref, product name) are kept UNIQUE
-- within a company, so each can be looked up either way.

-- Categories: one row per category name, per company.
CREATE TABLE categories (
  org_id      text   NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 60),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

-- Customers: one row per customer, per company. Their name and city are
-- stored HERE and nowhere else, so they can't disagree any more.
CREATE TABLE customers (
  org_id      text   NOT NULL,
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 120),
  -- Stored in lower case, so 'Orders@X.com' and 'orders@x.com' can't be two customers.
  email       text   NOT NULL CHECK (email = lower(email) AND email LIKE '%_@_%' AND length(email) <= 254),
  city        text   NOT NULL CHECK (btrim(city) <> '' AND length(city) <= 80),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

-- Products: one row per product, per company, pointing at its category.
-- list_price is today's catalog price.
CREATE TABLE products (
  org_id      text           NOT NULL,
  product_id  bigint         GENERATED ALWAYS AS IDENTITY,
  category_id bigint         NOT NULL,
  name        text           NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 120),
  list_price  numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

-- Orders: one row per order, pointing at its customer. No customer details here.
CREATE TABLE orders (
  org_id      text   NOT NULL,
  order_id    bigint GENERATED ALWAYS AS IDENTITY,
  order_ref   text   NOT NULL CHECK (btrim(order_ref) <> '' AND length(order_ref) <= 40),
  customer_id bigint NOT NULL,
  order_date  date   NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

-- Order items: one row per product on an order.
CREATE TABLE order_items (
  org_id     text           NOT NULL,
  order_id   bigint         NOT NULL,
  product_id bigint         NOT NULL,
  quantity   integer        NOT NULL CHECK (quantity > 0),
  -- A COPY ON PURPOSE. It looks like a copy of products.list_price, which
  -- 3NF would remove. But it records a different fact: the price THIS sale
  -- was made at. Green Tea sold at 4.20 until May and 4.50 after. If lines
  -- read the catalog price instead, raising it would quietly rewrite every
  -- past order and invoice. So we keep it, and say so here.
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order takes its lines with it. A line can't exist without
  -- its order.
  FOREIGN KEY (org_id, order_id)   REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  -- Deleting a product that has been sold is refused (the default), so
  -- sales history is never lost by accident.
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

COMMENT ON COLUMN order_items.unit_price IS
  'Price this item was actually sold at. Deliberately copied from products.list_price at the time of sale; it must not change when the catalog price does.';
COMMENT ON COLUMN products.list_price IS 'Current catalog price. Past sales keep their own order_items.unit_price.';

-- Postgres indexes every primary key and UNIQUE constraint automatically,
-- but not foreign key columns. These make "orders of this customer",
-- "sales of this product" and "products in this category" fast.
CREATE INDEX orders_customer_idx     ON orders (org_id, customer_id);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX products_category_idx   ON products (org_id, category_id);

-- Fill them from the 2NF tables. Parents first, so every foreign key has
-- a row to point at.

-- Each distinct category name becomes one row.
INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, product_category
FROM staging.products_2nf;

-- Each customer once. Their orders disagree on name or city, so the most
-- recent order wins: Harbor Lane is in Southampton now, and Maple Street
-- Market's latest orders use its full name.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, lower(customer_email))
       org_id, customer_name, lower(customer_email), customer_city
FROM staging.orders_2nf
ORDER BY org_id, lower(customer_email), order_date DESC, order_ref DESC;

-- Products, swapping the category NAME for the category's id.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.product_category;

-- Orders, swapping the customer's email for the customer's id.
INSERT INTO orders (org_id, order_ref, customer_id, order_date)
SELECT o.org_id, o.order_ref, cu.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS cu ON cu.org_id = o.org_id AND cu.email = lower(o.customer_email);

-- Order items, swapping the order ref and product name for their ids.
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders   AS o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;

-- Check: every line arrived (an inner JOIN that found no match would have
-- silently dropped it), and the revenue is unchanged.
DO $$
DECLARE
  lines_2nf   bigint;
  lines_3nf   bigint;
  revenue_2nf numeric;
  revenue_3nf numeric;
BEGIN
  SELECT count(*), sum(quantity * unit_price) INTO lines_2nf, revenue_2nf FROM staging.order_lines_2nf;
  SELECT count(*), sum(quantity * unit_price) INTO lines_3nf, revenue_3nf FROM order_items;
  IF lines_3nf <> lines_2nf OR revenue_3nf IS DISTINCT FROM revenue_2nf THEN
    RAISE EXCEPTION '3NF lost data: % lines / % revenue in 2NF, % lines / % revenue in 3NF',
      lines_2nf, revenue_2nf, lines_3nf, revenue_3nf;
  END IF;
END $$;
