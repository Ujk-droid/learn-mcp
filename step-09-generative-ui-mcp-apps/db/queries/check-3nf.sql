-- After 0004: rows in each 3NF table.
SELECT (SELECT count(*) FROM categories  WHERE org_id = 'demo') AS categories,
       (SELECT count(*) FROM customers   WHERE org_id = 'demo') AS customers,
       (SELECT count(*) FROM products    WHERE org_id = 'demo') AS products,
       (SELECT count(*) FROM orders      WHERE org_id = 'demo') AS orders,
       (SELECT count(*) FROM order_items WHERE org_id = 'demo') AS order_items,
       (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = 'demo') AS revenue;

-- The two customers that used to disagree: now one row each.
SELECT name, email, city
FROM customers
WHERE org_id = 'demo' AND email IN ('orders@harborlane.example.com', 'buying@maplestreet.example.com');

-- The copy on purpose: Green Tea's past sales keep the price they were sold at.
SELECT p.name, p.list_price AS catalog_price_now, oi.unit_price AS sold_at, count(*) AS order_lines
FROM order_items AS oi
JOIN products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = 'demo' AND p.name = 'Green Tea 100 bags'
GROUP BY p.name, p.list_price, oi.unit_price
ORDER BY sold_at;

-- The constraints at work. Each statement below must FAIL, inside a
-- transaction that is rolled back. (The runner stops at the first error,
-- so try them one at a time if you want to see each message.)
BEGIN;
-- An order pointing at a customer id that doesn't exist in this company:
INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ('demo', 'SO-9999', 999999, DATE '2026-11-29');
ROLLBACK;
