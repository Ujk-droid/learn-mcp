-- After 0003: how many rows each 2NF table holds.
SELECT (SELECT count(*) FROM staging.orders_2nf      WHERE org_id = 'demo') AS orders,
       (SELECT count(*) FROM staging.products_2nf    WHERE org_id = 'demo') AS products,
       (SELECT count(*) FROM staging.order_lines_2nf WHERE org_id = 'demo') AS order_lines,
       (SELECT sum(quantity * unit_price) FROM staging.order_lines_2nf WHERE org_id = 'demo') AS revenue;

-- Each product now has ONE category and ONE current price.
SELECT product_name, product_category, list_price
FROM staging.products_2nf
WHERE org_id = 'demo' AND product_name IN ('Oat Biscuits 300g', 'Green Tea 100 bags');

-- What 2NF did NOT fix: a customer's name and city still repeat on every order.
SELECT customer_email,
       array_agg(DISTINCT customer_name) AS names_on_file,
       array_agg(DISTINCT customer_city) AS cities_on_file,
       count(*)                          AS orders_repeating_them
FROM staging.orders_2nf
WHERE org_id = 'demo'
GROUP BY customer_email
HAVING count(DISTINCT customer_name) > 1 OR count(DISTINCT customer_city) > 1;
