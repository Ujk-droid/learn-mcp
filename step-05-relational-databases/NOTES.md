**Live MCP URL:** https://learn-mcp-step-05.uzma-mcp.workers.dev/mcp

# Step 05 notes: relational databases on Neon

## What's in this step

- **Business database:** Neon Postgres, on its own branch `step-05` (with `step-05-dev` for experiments and tests). Auth stays in D1 (`learn-mcp-step-05-auth`). The KV notes tools and the `NOTES` binding are gone.
- **Driver and migrations:** `pg` from the Worker, one connection per request, with the connection string in the `DATABASE_URL` secret. Schema changes are plain SQL files in `db/migrations/`, applied in order by `scripts/migrate.ts`, each one in a transaction, and recorded so it never runs twice.
- **Demo data:** a year of sales for one sample company (`demo`), December 2025 to November 2026. `npm run db:seed` copies it into my own company, so my signed-in account sees it.
- **Company scoping:** every business row carries `org_id`, and every query gets the caller's company from the verified token as `$1`. No tool takes a company id.

## From a flat spreadsheet to 3NF

The starting point is `staging.flat_sales` (migration 0001): the spreadsheet as it arrived, with **298 rows** and one row per order line. Every row repeats the customer's name, email and city and the product's name, category and price. The data covers **118 orders** from **11 customers** for **16 products**, with total revenue of **12,186.20**.

Each step below is one migration. Each one ends with a check that raises an error (and rolls the migration back) if a line or any revenue went missing.

### 1NF: one value per cell (migration 0002)

**The rule:** every cell holds one value, there are no repeating groups, and every row has a real key.

**What broke it:**

- **Three cells listed several products.** On those rows, the price and quantity were empty:
  - SO-1015: `Green Tea 100 bags x6, Oat Biscuits 300g x10`, with the category `Beverages, Snacks` (two values in one cell)
  - SO-1058: `Dish Soap 750ml x12, Bin Bags 50 pack x4`
  - SO-1102: `Hand Soap 500ml x6, Toothpaste 100ml x6, Shampoo 400ml x3`
- **The key was only a row number.** `row_no` is a position in a spreadsheet, not something the row describes.

**The fix:** `staging.order_lines_1nf`.

- Each multi-product cell is split into one row per product.
- Each split item gets its price and category from that product's nearest sale by date.
- Each row is keyed by `(org_id, order_ref, product_name)`.
- SO-1102 had Shampoo inside the cell **and** on its own row, so the two quantities are added together.

This gives 298 − 3 + 7 − 1 = **301 order lines** and **2,439 units**. 1NF doesn't remove the repeated customer and product details. The next two forms do that.

### 2NF: every column needs the whole key (migration 0003)

**The rule:** in a table with a composite key, every non-key column depends on the whole key, not just part of it.

For each column, I asked: do I need both the order and the product to know this?

| Column | Depends on | Where it goes |
| --- | --- | --- |
| `order_date`, `customer_name`, `customer_email`, `customer_city` | the order alone | `orders_2nf` |
| `product_category` | the product alone | `products_2nf` |
| `quantity` | order **and** product | stays on the line |
| `unit_price` | order **and** product (Green Tea sold at 4.20, then 4.50) | stays on the line |

**Why it mattered:** the category depended on the product alone, so it could disagree from line to line. Oat Biscuits 300g was filed under `Snacks` on some lines and `Biscuits` on others. In `products_2nf` the most recent sale wins, and its `list_price` is today's catalog price.

### 3NF: no column depends on another non-key column (migration 0004)

**The rule:** every fact is about the key, the whole key and nothing but the key.

**What broke it:**

- **Customer details on the order.** In `orders_2nf`, the customer's name and city depend on `customer_email`, which isn't the key. The chain is order → customer → city, so each order kept its own copy, and the copies disagreed:
  - **Harbor Lane Grocers** is in Portsmouth on some of its 17 orders and Southampton on others.
  - **Maple Street Market** is also called "Maple St. Market" on some of its 19 orders.
- **Categories as free text.** A typo or second spelling becomes a new category. A category is a thing that several products share, so it gets its own lookup table.

**The fix:** the five real tables in `public`.

- Each customer, product and category is stored once, so the copies can't disagree any more.
- Where the old copies disagreed, the most recent order wins: Harbor Lane is in **Southampton**, and Maple Street uses its full name.

| Table | Demo rows |
| --- | ---: |
| `categories` | 5 (Beverages, Home & Gifts, Household, Personal Care, Snacks) |
| `customers` | 11 |
| `products` | 16 |
| `orders` | 118 |
| `order_items` | 301 |

### Rules shared by all five tables

- **Company in every key.** Each primary key starts with `org_id`, and each foreign key includes it (book lesson 19.7). A row can't point at another company's row.
- **Ids from Postgres.** Ids are `GENERATED ALWAYS AS IDENTITY`.
- **Natural names stay unique per company:** email, `order_ref`, and product and category names.
- **CHECK rules:**
  - text can't be blank and has length limits
  - emails must be lower case
  - prices must be zero or more
  - quantities must be more than zero
- **Deletes:** deleting an order deletes its lines with it (`ON DELETE CASCADE`).
- **Indexes:** foreign key columns get their own indexes, because Postgres doesn't add them automatically.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has"
    products   ||--o{ order_items : "sold as"

    categories {
        text   org_id PK
        bigint category_id PK
        text   name "UNIQUE per company"
    }
    customers {
        text   org_id PK
        bigint customer_id PK
        text   name
        text   email "UNIQUE per company, lower case"
        text   city
    }
    products {
        text    org_id PK
        bigint  product_id PK
        bigint  category_id FK "with org_id"
        text    name "UNIQUE per company"
        numeric list_price "today's catalog price"
    }
    orders {
        text   org_id PK
        bigint order_id PK
        text   order_ref "UNIQUE per company"
        bigint customer_id FK "with org_id"
        date   order_date
    }
    order_items {
        text    org_id PK
        bigint  order_id PK "FK with org_id"
        bigint  product_id PK "FK with org_id"
        integer quantity "more than 0"
        numeric unit_price "copy kept on purpose"
    }
```

## The copy kept on purpose

`order_items.unit_price` looks like a copy of `products.list_price`, which 3NF would remove. It records a different fact, though: the price **this** sale was made at.

Green Tea 100 bags sold at **4.20** until May 2026 and at **4.50** after. If order lines read the catalog price instead, every price rise would quietly rewrite past orders and invoices. So the copy stays, with a column comment that says so, and `describe_schema` shows that comment.

## The tools

All three sales tools are read-only (`readOnlyHint: true`) and scoped to the caller's company. None of them takes SQL or a company id. Unknown arguments are refused.

- **`describe_schema`** lists the five tables with their columns, types, keys, UNIQUE and CHECK rules, and how many rows the caller's company has in each.
- **`answer_business_question`** answers one of ten fixed questions:
  - `monthly_revenue`
  - `top_products`
  - `best_customers`
  - `revenue_by_category`
  - `average_order_value`
  - `repeat_customers`
  - `revenue_by_city`
  - `slow_movers`
  - `largest_orders`
  - `sales_by_weekday`

  It can also filter by `year` and take a `limit` from 1 to 50.
- **`compare_designs`** asks the same question of the flat spreadsheet and of the normalized tables, then shows the differences and the anomalies:
  - **Total revenue:** the spreadsheet can't price the three multi-product cells. It reaches 12,058.85, not 12,186.20.
  - **Customers:** it splits Maple Street Market in two.
  - **Revenue by city:** it still books some of Harbor Lane's revenue to Portsmouth.
- **`list_company_members`** (from step 4) is for admins only.

## The schema fix (MCP Inspector)

**The problem:** in the MCP Inspector, `answer_business_question` and `compare_designs` showed a "schema compatibility" warning and no input fields, so they couldn't be run.

**The cause:** the MCP SDK turns Zod schemas into JSON Schema draft 2020-12, and Zod adds a `"$schema": "https://json-schema.org/draft/2020-12/schema"` line at the top. The Inspector's validator only knows draft-07. When it sees a version it doesn't know, it gives up and draws no form. `describe_schema` and `list_company_members` had the same line, but they have no inputs, so nothing looked wrong.

**The fix:** `src/tools/plain-schema.ts`.

- `plainSchema()` sends each tool's schemas as plain draft-07, with no `$schema` line. The Inspector, Claude and ChatGPT all accept that.
- Arguments are still checked against the original strict Zod schema, so `sql`, `org_id` and any other unknown argument are still refused.
- A new test fails if a `$schema` line ever comes back.
- `list_company_members` used a plain `z.object({})`, which quietly ignored unknown arguments instead of refusing them. It's now strict like the other tools. Step 07's cross-tenant test found this.

## Tests

`npm test` runs in the Workers runtime (`@cloudflare/vitest-plugin`). The Neon tests use **step-05-dev**: each run copies the demo data into a fresh test company and deletes it at the end. Without a connection string, those tests skip.

- **Neon connection:**
  - a query runs from the Worker
  - the caller's company is always bound as `$1`
  - the flat spreadsheet has 298 rows
- **Tool definitions:**
  - the three sales tools are read-only, and there are no notes tools
  - schemas are plain JSON Schema, with no `$schema` line, the question menu as a string enum, and unknown keys closed
- **Inputs are a fixed menu:**
  - SQL in place of a question is refused
  - an extra `sql` argument, a bad limit or year, or no question at all is refused
  - an unknown comparison is refused
  - an extra argument to `describe_schema` is refused
- **`answer_business_question`:**
  - all ten questions are answered
  - totals match the demo data (118 orders, 12,186.20)
  - monthly revenue adds up to the total
  - the year filter and the limit work
  - each customer appears once, with today's city
  - the slowest mover is the product that sold only once
- **`describe_schema`:**
  - the five tables have the right row counts (5, 11, 16, 118, 301)
  - the company is in every key
  - the copy kept on purpose is explained
- **`compare_designs`:**
  - Harbor Lane's two cities
  - Maple Street split in two
  - the spreadsheet under-counts revenue it can't price
- **Tenant isolation:**
  - each company sees only its own totals, customers, row counts, spreadsheet and anomalies
  - a member of the same company sees that company's data
  - no tool lets the caller name a company (an `org_id` argument is refused)
  - a company with no data gets an honest empty answer
- **Auth and security (carried over from step 4):**
  - discovery documents
  - a personal company on sign-up
  - 401s for a missing, fake or wrong-audience token
  - a removed member or a demotion takes effect on the next call
  - consent page escaping and signing
  - redirect URI rules
  - CSRF and CORS refusals
  - secret checks

## In my own words
**Why 3NF:** A shop that was first in Saddar later moved to Gulshan, so in the old data it showed up with two different addresses. But if my WhatsApp contact changes, only the number changes in one place.

**Copy kept on purpose (`unit_price`):** Suppose I ate a biryani two months ago when its price was 500, and now the same biryani costs 600. The slip from when I ate it will still show the old price, and later slips will show 600.

## Reflection

- What I learned: I had implemented the steps I've done so far before, but I implemented many things without knowing why. Now the reasons for implementing them have become clear, and every step clears my concepts.
- What was hard and how I solved it: I have used Neon databases before, so there was no problem. It is my favourite, so nothing in it was hard for me.
- What I'll learn next: Next, I want to learn how logout, two-factor authentication and forgot password are added to a connector. Every other step is clearing my concepts.
