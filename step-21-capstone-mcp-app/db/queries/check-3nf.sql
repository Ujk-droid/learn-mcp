-- 3NF in Stockroom Inventory: no non-key column depends on another non-key column.
-- Supplier and product names live in their own tables; POs and lines keep ids.
-- Run with: npm run db:query -- db/queries/check-3nf.sql

-- Row counts in the separate 3NF tables.
SELECT (SELECT count(*) FROM inventory_products) AS products,
       (SELECT count(*) FROM suppliers) AS suppliers,
       (SELECT count(*) FROM supplier_products) AS supplier_products,
       (SELECT count(*) FROM stock_movements) AS movements,
       (SELECT count(*) FROM purchase_orders) AS purchase_orders,
       (SELECT count(*) FROM purchase_order_lines) AS purchase_order_lines;

-- Currency and fiscal year are stored once per company, not copied onto every product or PO.
SELECT org_id, currency, fiscal_year_start_month, reorder_approval_threshold
FROM company_settings
ORDER BY org_id;

-- A PO stores the supplier id; the name is read from suppliers.
SELECT po.org_id,
       po.po_number,
       s.name AS supplier_name,
       po.status
FROM purchase_orders po
JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
ORDER BY po.org_id, po.po_number;

-- A PO line stores the product id; the SKU and name are read from inventory_products.
SELECT l.org_id,
       po.po_number,
       p.sku,
       p.name AS product_name,
       l.quantity,
       l.unit_cost
FROM purchase_order_lines l
JOIN purchase_orders po ON po.org_id = l.org_id AND po.id = l.purchase_order_id
JOIN inventory_products p ON p.org_id = l.org_id AND p.id = l.product_id
ORDER BY l.org_id, po.po_number, p.sku;

-- Referential integrity: no PO points at a supplier in another company or a missing one. Expect no rows.
SELECT po.org_id, po.po_number, po.supplier_id
FROM purchase_orders po
LEFT JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
WHERE s.id IS NULL
ORDER BY po.org_id, po.po_number;

-- Referential integrity: no PO line points at a product in another company or a missing one. Expect no rows.
SELECT l.org_id, l.id AS line_id, l.product_id
FROM purchase_order_lines l
LEFT JOIN inventory_products p ON p.org_id = l.org_id AND p.id = l.product_id
WHERE p.id IS NULL
ORDER BY l.org_id, l.id;
