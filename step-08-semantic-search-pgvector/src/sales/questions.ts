/**
 * The ten business questions answer_business_question can answer. Each is a
 * FIXED query we wrote and reviewed. The model only picks a name from this
 * list; it never supplies SQL.
 *
 * Parameters, the same in every query:
 *   $1  the caller's company (bound by forTenant's query, from the verified sign-in)
 *   $2  year, or NULL for all time
 *   $3  limit (only in the queries with usesLimit; Postgres rejects a
 *       parameter that a query never uses, so the others don't get it)
 *
 * Every join matches org_id as well as the id, so even a join can't pair one
 * company's order with another company's product (the foreign keys forbid
 * such rows too).
 *
 * Money is rounded to 2 decimals and sent as a number; dates as 'YYYY-MM-DD'.
 */

// Shared pieces, so the ten queries read the same way.
const REVENUE = "round(sum(oi.quantity * oi.unit_price), 2)::float8";
const IN_YEAR = "($2::int IS NULL OR extract(year FROM o.order_date) = $2::int)";
const ORDER_LINES = `orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;

export interface BusinessQuestion {
  summary: string;
  usesLimit: boolean;
  sql: string;
}

export const QUESTIONS = {
  monthly_revenue: {
    summary: "Revenue and number of orders per month (up to 60 months, oldest first).",
    usesLimit: false,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
        FROM ${ORDER_LINES}
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY 1
       ORDER BY 1
       LIMIT 60`,
  },
  top_products: {
    summary: "Best-selling products by revenue, with units sold.",
    usesLimit: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(oi.quantity)::int AS units,
             ${REVENUE} AS revenue
        FROM ${ORDER_LINES}
        JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY p.product_id, p.name, c.name
       ORDER BY revenue DESC, product
       LIMIT $3`,
  },
  best_customers: {
    summary: "Customers who spent the most, with their city and number of orders.",
    usesLimit: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
        FROM ${ORDER_LINES}
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY cu.customer_id, cu.name, cu.city
       ORDER BY revenue DESC, customer
       LIMIT $3`,
  },
  revenue_by_category: {
    summary: "Revenue and units per product category.",
    usesLimit: false,
    sql: `
      SELECT c.name AS category,
             count(DISTINCT p.product_id)::int AS products_sold,
             sum(oi.quantity)::int AS units,
             ${REVENUE} AS revenue
        FROM ${ORDER_LINES}
        JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY c.category_id, c.name
       ORDER BY revenue DESC, category
       LIMIT 50`,
  },
  average_order_value: {
    summary: "Number of orders, total revenue and the average order value (one row).",
    usesLimit: false,
    sql: `
      WITH order_totals AS (
        SELECT o.order_id, sum(oi.quantity * oi.unit_price) AS total
          FROM ${ORDER_LINES}
         WHERE o.org_id = $1 AND ${IN_YEAR}
         GROUP BY o.order_id
      )
      SELECT count(*)::int AS orders,
             round(sum(total), 2)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value,
             round(max(total), 2)::float8 AS largest_order
        FROM order_totals
      HAVING count(*) > 0`,
  },
  repeat_customers: {
    summary: "Customers who ordered at least twice, with their first and last order dates.",
    usesLimit: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(*)::int AS orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
        FROM orders o
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY cu.customer_id, cu.name, cu.city
      HAVING count(*) >= 2
       ORDER BY orders DESC, customer
       LIMIT $3`,
  },
  revenue_by_city: {
    summary: "Revenue, customers and orders per customer city.",
    usesLimit: true,
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
        FROM ${ORDER_LINES}
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY cu.city
       ORDER BY revenue DESC, cu.city
       LIMIT $3`,
  },
  slow_movers: {
    summary: "Products that sold the fewest units (including products that never sold), with the last sale date.",
    usesLimit: true,
    // LEFT JOIN keeps products with no sales in the period (units 0).
    sql: `
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(s.quantity), 0)::int AS units,
             to_char(max(s.order_date), 'YYYY-MM-DD') AS last_sold
        FROM products p
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        LEFT JOIN (
          SELECT oi.org_id, oi.product_id, oi.quantity, o.order_date
            FROM ${ORDER_LINES}
           WHERE o.org_id = $1 AND ${IN_YEAR}
        ) s ON s.org_id = p.org_id AND s.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.product_id, p.name, c.name
       ORDER BY units, product
       LIMIT $3`,
  },
  largest_orders: {
    summary: "The biggest orders by value, with date, customer and number of items.",
    usesLimit: true,
    sql: `
      SELECT o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
             cu.name AS customer,
             count(*)::int AS items,
             sum(oi.quantity)::int AS units,
             ${REVENUE} AS total
        FROM ${ORDER_LINES}
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY o.order_id, o.order_ref, o.order_date, cu.name
       ORDER BY total DESC, o.order_ref
       LIMIT $3`,
  },
  sales_by_weekday: {
    summary: "Orders and revenue by day of the week, Monday first.",
    usesLimit: false,
    sql: `
      SELECT to_char(o.order_date, 'FMDay') AS weekday,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
        FROM ${ORDER_LINES}
       WHERE o.org_id = $1 AND ${IN_YEAR}
       GROUP BY extract(isodow FROM o.order_date), to_char(o.order_date, 'FMDay')
       ORDER BY extract(isodow FROM o.order_date)`,
  },
} as const satisfies Record<string, BusinessQuestion>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];
