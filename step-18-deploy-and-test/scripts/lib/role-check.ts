/**
 * The ROLE CHECK (book lessons 19.8, 19.10, 19.12): reads the LIVE database's
 * roles, policies, keys and grants, and reports every way a query could get
 * around row-level security. Run by `npm run check:roles` (as the owner) and
 * by the data matrix test, including inside a transaction where a bug has
 * been planted (it only reads, so it sees uncommitted changes too).
 *
 * It needs only a client; it imports nothing Workers-only or Node-only.
 */
import type { ClientBase } from "pg";
import type { Problem } from "./query-check.ts";

export const CONNECTOR_ROLE = "stockroom_app";

/** Schemas Postgres and Neon own; their objects aren't ours to check. */
const SYSTEM_SCHEMAS = `('pg_catalog', 'information_schema', 'pg_toast')`;

export interface RoleCheckResult {
  problems: Problem[];
  /** Facts about the role running the check (the owner), for the script to explain. */
  owner: { name: string; bypassesRls: boolean };
}

export async function checkRoles(db: ClientBase, connector = CONNECTOR_ROLE): Promise<RoleCheckResult> {
  const problems: Problem[] = [];
  const add = (rule: string, detail: string, where = "database") => problems.push({ file: where, rule, detail });
  const rows = async <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<R>(sql, params)).rows;

  // 1. The connector exists and can't skip RLS or change anything.
  const [role] = await rows<{ rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean }>(
    "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1",
    [connector],
  );
  if (!role) {
    add("connector-missing", `role ${connector} doesn't exist: run the migrations (0005)`);
  } else {
    for (const [attribute, on] of Object.entries(role)) if (on) add("connector-too-powerful", `${connector} has ${attribute.replace(/^rol/, "").toUpperCase()}`);
  }

  // Everything below 1 asks about the connector by name; Postgres errors on
  // an unknown role, so stop at the table-level checks if it doesn't exist.
  const connectorExists = role !== undefined;

  // 2. ...not even by switching to a role it is a member of (SET ROLE).
  for (const m of !connectorExists ? [] : await rows<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
    `WITH RECURSIVE member_of(oid) AS (
       SELECT roleid FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)
       UNION
       SELECT a.roleid FROM pg_auth_members a JOIN member_of m ON a.member = m.oid)
     SELECT r.rolname, r.rolsuper, r.rolbypassrls FROM member_of m JOIN pg_roles r ON r.oid = m.oid`,
    [connector],
  )) {
    if (m.rolsuper || m.rolbypassrls || m.rolname === "neon_superuser") {
      add("connector-too-powerful", `${connector} is a member of ${m.rolname}, which can skip row-level security`);
    }
  }

  // 3. Every table with company rows has RLS enabled AND forced.
  const tenantTables = await rows<{ name: string; enabled: boolean; forced: boolean }>(
    `SELECT c.oid::regclass::text AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
      WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
      ORDER BY 1`,
  );
  for (const t of tenantTables) {
    if (!t.enabled) add("rls-not-enabled", `${t.name} holds company rows but row level security is off`);
    if (!t.forced) add("rls-not-forced", `${t.name} holds company rows but row level security isn't FORCEd`);
  }

  // 4. Every policy is for the connector only, reads the company setting,
  //    and says WITH CHECK when it allows writes.
  const policies = await rows<{ table: string; name: string; roles: string[]; cmd: string; permissive: string; qual: string | null; with_check: string | null }>(
    `SELECT format('%I.%I', schemaname, tablename) AS table, policyname AS name, roles::text[] AS roles,
            cmd, permissive, qual, with_check
       FROM pg_policies WHERE schemaname NOT IN ${SYSTEM_SCHEMAS}`,
  );
  for (const p of policies) {
    const where = `policy ${p.name} on ${p.table}`;
    if (p.roles.length !== 1 || p.roles[0] !== connector) add("policy-role", `${where} applies to ${p.roles.join(", ")}, not only ${connector}`);
    if (p.cmd !== "INSERT" && !p.qual?.includes("app.tenant_id")) add("policy-company", `${where}: USING doesn't compare with app.tenant_id (${p.qual ?? "none"})`);
    if (["ALL", "INSERT", "UPDATE"].includes(p.cmd)) {
      if (p.with_check === null) add("policy-without-with-check", `${where} allows ${p.cmd} but has no WITH CHECK`);
      else if (!p.with_check.includes("app.tenant_id")) add("policy-company", `${where}: WITH CHECK doesn't compare with app.tenant_id (${p.with_check})`);
    }
  }

  // 5. Every table the connector can touch holds company rows and has a policy for it.
  const reachable = !connectorExists ? [] : await rows<{ name: string; has_org: boolean; policies: number }>(
    `SELECT c.oid::regclass::text AS name,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org,
            (SELECT count(*)::int FROM pg_policies p
              WHERE format('%I.%I', p.schemaname, p.tablename)::regclass = c.oid AND $1 = ANY (p.roles::text[])) AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        AND has_schema_privilege($1, n.oid, 'USAGE')
        AND (has_table_privilege($1, c.oid, 'SELECT') OR has_table_privilege($1, c.oid, 'INSERT')
          OR has_table_privilege($1, c.oid, 'UPDATE') OR has_table_privilege($1, c.oid, 'DELETE'))`,
    [connector],
  );
  for (const t of reachable) {
    if (!t.has_org) add("connector-reads-shared-table", `${connector} can read ${t.name}, which has no org_id column`);
    else if (t.policies === 0) add("connector-table-without-policy", `${connector} can reach ${t.name} but no policy names it (it sees nothing; is the grant a mistake?)`);
  }

  // 6. Keys: every primary key and unique index includes org_id, and every
  //    foreign key carries org_id on both sides (lesson 19.10, gap 1).
  for (const k of await rows<{ name: string; table: string }>(
    `SELECT i.indexrelid::regclass::text AS name, i.indrelid::regclass::text AS table
       FROM pg_index i
       JOIN pg_attribute org ON org.attrelid = i.indrelid AND org.attname = 'org_id'
       JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE i.indisunique AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        AND NOT (org.attnum = ANY (i.indkey::int2[]))`,
  )) {
    add("key-without-company", `unique key ${k.name} on ${k.table} doesn't include org_id: an "already exists" error would compare across companies`);
  }
  for (const f of await rows<{ name: string; table: string }>(
    `SELECT con.conname AS name, con.conrelid::regclass::text AS table
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute org ON org.attrelid = con.conrelid AND org.attname = 'org_id'
      WHERE con.contype = 'f'
        AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        AND n.nspname NOT LIKE 'pg_toast%'
        AND n.nspname NOT LIKE 'pg_temp%'
        AND NOT (org.attnum = ANY (con.conkey)
             AND EXISTS (SELECT 1 FROM pg_attribute r
                          WHERE r.attrelid = con.confrelid AND r.attname = 'org_id' AND r.attnum = ANY (con.confkey)))`,
  )) {
    add("foreign-key-without-company", `foreign key ${f.name} on ${f.table} doesn't match org_id, so a row could point at another company's row`);
  }

  // 7. TRUNCATE: RLS doesn't apply to it. Neither role may have it.
  for (const t of !connectorExists ? [] : await rows<{ name: string; role: string }>(
    `SELECT c.oid::regclass::text AS name, r.role
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN (VALUES ($1::text), (current_user::text)) AS r(role)
      WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id')
        AND has_table_privilege(r.role, c.oid, 'TRUNCATE')`,
    [connector],
  )) {
    add("truncate", `${t.role} may TRUNCATE ${t.name}, which empties every company's rows (row-level security doesn't apply)`);
  }

  // 8. No SECURITY DEFINER function the connector can call.
  for (const fn of !connectorExists ? [] : await rows<{ name: string }>(
    `SELECT p.oid::regprocedure::text AS name
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        AND has_schema_privilege($1, n.oid, 'USAGE') AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    [connector],
  )) {
    add("security-definer", `${connector} can call ${fn.name}, which is SECURITY DEFINER and runs with its owner's rights`);
  }

  // 9. No view the connector can read unless it is security_invoker, and no materialized view.
  for (const v of !connectorExists ? [] : await rows<{ name: string; kind: string; options: string[] | null }>(
    `SELECT c.oid::regclass::text AS name, c.relkind::text AS kind, c.reloptions::text[] AS options
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        AND has_schema_privilege($1, n.oid, 'USAGE') AND has_table_privilege($1, c.oid, 'SELECT')`,
    [connector],
  )) {
    if (v.kind === "m") add("materialized-view", `${connector} can read materialized view ${v.name}, a copy of rows with no RLS`);
    else if (!(v.options ?? []).some((o) => /^security_invoker=(true|on|1)$/i.test(o))) {
      add("view-without-security-invoker", `${connector} can read view ${v.name}, which reads with its owner's rights`);
    }
  }

  // 10. The connector can't create objects anywhere, and owns nothing.
  for (const s of !connectorExists ? [] : await rows<{ name: string }>(
    `SELECT nspname AS name FROM pg_namespace
      WHERE nspname NOT IN ${SYSTEM_SCHEMAS} AND nspname NOT LIKE 'pg_temp%' AND nspname NOT LIKE 'pg_toast%'
        AND has_schema_privilege($1, oid, 'CREATE')`,
    [connector],
  )) {
    add("connector-can-create", `${connector} can CREATE objects in schema ${s.name}`);
  }
  for (const o of !connectorExists ? [] : await rows<{ name: string }>(
    `SELECT c.oid::regclass::text AS name FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
    [connector],
  )) {
    add("connector-owns-object", `${connector} owns ${o.name}; owners can change and drop it`);
  }

  const [me] = await rows<{ name: string; bypass: boolean }>(
    // Role ATTRIBUTES aren't inherited through membership, so what decides
    // whether the owner's own queries skip RLS is its own rolbypassrls.
    "SELECT rolname::text AS name, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user",
  );
  return { problems, owner: { name: me?.name ?? "unknown", bypassesRls: me?.bypass ?? false } };
}
