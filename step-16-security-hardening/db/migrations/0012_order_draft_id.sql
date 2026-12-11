-- 0012: which draft an order came from (step 11, Durable Objects).
--
-- submit_draft turns the user's draft (kept in their UserState Durable
-- Object) into an order here, then clears the draft. If the connection drops
-- AFTER the order is saved but BEFORE the draft is cleared, the user retries.
-- The draft's id is stored with the order, so the retry finds the order it
-- already made and returns it, instead of creating a second one.
--
-- NULL for orders not made from a draft (create_order, the order form).
-- Postgres lets a UNIQUE index hold many NULLs, so those are unaffected.
-- The company is part of the key, like every other unique rule (0004, 0007):
-- a draft id can only ever collide with THIS company's orders.
--
-- No new grant and no new policy: 0005's table grants and 0006's
-- tenant_isolation policy on orders already cover a new column. Runs on the
-- shared database and on every dedicated tenant database
-- (`npm run db:migrate:all`). Older steps that share a database never read
-- the column, so it doesn't change them.
ALTER TABLE orders ADD COLUMN draft_id uuid;

CREATE UNIQUE INDEX orders_org_draft_key ON orders (org_id, draft_id);
