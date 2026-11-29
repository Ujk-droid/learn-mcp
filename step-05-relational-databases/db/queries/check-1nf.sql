-- After 0002: the 1NF table. Every row one product, nothing empty.
SELECT count(*)                  AS order_lines,
       count(DISTINCT order_ref) AS orders,
       sum(quantity)             AS units,
       sum(quantity * unit_price) AS revenue
FROM staging.order_lines_1nf
WHERE org_id = 'demo';

-- The three orders whose cells listed several products, now one row per product.
SELECT order_ref, product_name, product_category, unit_price, quantity
FROM staging.order_lines_1nf
WHERE org_id = 'demo' AND order_ref IN ('SO-1015', 'SO-1058', 'SO-1102')
ORDER BY order_ref, product_name;
