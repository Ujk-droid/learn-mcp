-- 2NF in Stockroom Inventory: every non-key column depends on the WHOLE key.
-- supplier_products has key (org_id, supplier_id, product_id): supplier_sku and
-- unit_cost belong to all three. A supplier's lead time belongs to the supplier alone.
-- Run with: npm run db:query -- db/queries/check-2nf.sql

-- One lead time per supplier, however many catalogue rows it has.
SELECT s.org_id,
       s.name,
       s.lead_time_days,
       count(sp.product_id) AS catalogue_rows
FROM suppliers s
LEFT JOIN supplier_products sp
  ON sp.org_id = s.org_id AND sp.supplier_id = s.id
GROUP BY s.org_id, s.name, s.lead_time_days
ORDER BY s.org_id, s.name;

-- Two lead times for one supplier would mean a supplier attribute was copied onto pair rows. Expect no rows.
SELECT s.org_id, s.name, count(DISTINCT s.lead_time_days) AS lead_times_on_file
FROM suppliers s
GROUP BY s.org_id, s.name
HAVING count(DISTINCT s.lead_time_days) > 1
ORDER BY s.org_id, s.name;

-- Pair-level attributes live with the pair, not on the product: same product, two suppliers, two costs.
SELECT sp.org_id,
       p.sku,
       s.name AS supplier_name,
       sp.supplier_sku,
       sp.unit_cost
FROM supplier_products sp
JOIN inventory_products p ON p.org_id = sp.org_id AND p.id = sp.product_id
JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id
ORDER BY sp.org_id, p.sku, s.name;

-- PO line quantity and unit cost depend on the PO AND the product, not on either alone.
SELECT po.org_id,
       po.po_number,
       p.sku,
       l.quantity,
       l.unit_cost
FROM purchase_order_lines l
JOIN purchase_orders po ON po.org_id = l.org_id AND po.id = l.purchase_order_id
JOIN inventory_products p ON p.org_id = l.org_id AND p.id = l.product_id
ORDER BY po.org_id, po.po_number, p.sku;
