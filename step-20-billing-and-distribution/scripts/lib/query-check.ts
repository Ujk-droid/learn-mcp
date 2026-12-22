/**
 * The QUERY CHECK (book lessons 19.10 and 19.12): reads the Worker's source
 * and the migrations, WITHOUT a database, and reports every place that breaks
 * a tenant-isolation rule. Run by `npm run check:queries` and by the data
 * matrix test (tests/data-matrix.test.ts).
 *
 * It is a lint, not a SQL parser: it reads the string and template literals
 * in the code and the statements in the .sql files, and looks for patterns.
 * It catches the common mistakes (a query with no company filter, a database
 * call outside forTenant, a policy without WITH CHECK) quickly and on every
 * run; code review still reads everything it can't understand.
 *
 * Pure functions over text, so it runs in Node and in the Workers test runtime.
 */

export interface Problem {
  file: string;
  rule: string;
  detail: string;
}

/** The tables that hold company rows and that the connector may touch. */
export const BUSINESS_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
  "flat_sales",
  "company_settings",
  // Step 08: search by meaning (migration 0009).
  "policy_documents",
  "policy_passages",
  // Step 10: each company's playbook (migration 0011).
  "company_playbooks",
  // Step 12: background order imports (migration 0013).
  "imports",
  "import_row_results",
  // Step 13: year-end sales reports (migration 0014).
  "sales_reports",
  "report_tasks",
  "event_outbox",
  "audit_log",
  // Step 20: billing (migration 0018). The plans catalogue has no org_id and isn't listed.
  "company_plans",
  "checkout_sessions",
  "stripe_events",
] as const;

/**
 * Step 20: the ONE kind of query allowed to read a business table without
 * `org_id = $1`: the Stripe webhook's narrow lookup, which finds WHICH
 * company a checkout session or subscription belongs to. Only in the DB
 * door, and only when it reads through the app.billing_lookup setting that
 * migration 0018's SELECT-only lookup policies match (no company set, one
 * exact id). Anything else still fails.
 */
export const BILLING_LOOKUP = /current_setting\(\s*'app\.billing_lookup'\s*,\s*true\s*\)/i;

/** The one file allowed to open connections, read HYPERDRIVE and call set_config. */
export const DB_DOOR = "src/db/client.ts";

/**
 * Files under src/ that the Worker never runs, with the reason. They are
 * shared with the owner-side Node scripts and tests, so they don't follow
 * the connector's rules.
 */
export const NOT_WORKER_CODE: Record<string, string> = {
  "src/db/seed.ts": "copies demo data between companies as the OWNER (scripts/seed-company.ts and tests), never imported by the Worker",
  "src/db/connection-string.ts": "TLS settings for the owner's direct connection string in the Node scripts",
};

// ---------------------------------------------------------------------------
// Source rules

const STATEMENT_START = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;
const TABLES = BUSINESS_TABLES.join("|");
/** A table a statement reads from or writes to (JOINs ride on the driving table's filter). */
const DRIVING_REF = new RegExp(String.raw`\b(?:FROM|UPDATE)\s+(?:(?:public|staging)\.)?(?:${TABLES})\b`, "gi");
/** FROM ${SOME_FRAGMENT}: a table list built from a constant, e.g. FROM ${ORDER_LINES}. */
const INTERPOLATED_FROM = /\bFROM\s+\$\{/gi;
const INSERT_INTO = new RegExp(String.raw`\bINSERT\s+INTO\s+(?:(?:public|staging)\.)?(?:${TABLES})\s*\(\s*org_id\b`, "i");
const ANY_INSERT = new RegExp(String.raw`\bINSERT\s+INTO\s+(?:(?:public|staging)\.)?(?:${TABLES})\b`, "i");
const COMPANY_FILTER = /\borg_id\s*=\s*\$1\b/g;

export function checkSources(files: Record<string, string>): Problem[] {
  const problems: Problem[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (!file.startsWith("src/") || !file.endsWith(".ts") || file in NOT_WORKER_CODE) continue;
    const code = stripComments(text);
    const add = (rule: string, detail: string) => problems.push({ file, rule, detail });

    // Rule: every database call goes through forTenant (src/db/client.ts).
    if (file !== DB_DOOR) {
      if (/^\s*import\s+(?!type\b)[^;]*from\s+["']pg["']/m.test(code)) {
        add("db-outside-forTenant", "imports the `pg` driver; only src/db/client.ts may open connections (use forTenant)");
      }
      if (/\bHYPERDRIVE\b/.test(code)) {
        add("db-outside-forTenant", "reads the HYPERDRIVE binding; only src/db/client.ts may (use forTenant)");
      }
      if (/\bnew\s+(?:pg\.)?(?:Client|Pool)\s*\(/.test(code)) {
        add("db-outside-forTenant", "creates a database client; only src/db/client.ts may (use forTenant)");
      }
      if (/\bset_config\s*\(/i.test(code)) {
        add("company-set-outside-forTenant", "calls set_config; the company is set in ONE place, forTenant");
      }
    }

    // Rule: the company is set for one transaction only, never connection-wide.
    if (/set_config\s*\([^)]*,\s*false\s*\)/i.test(code) || /\bSET\s+(?:SESSION\s+)?app\.tenant_id\b/i.test(code)) {
      add("company-set-connection-wide", "sets app.tenant_id for the whole connection; a pooled connection would carry it to the next request");
    }

    // Rule: every query names the company as $1.
    for (const literal of stringLiterals(text)) {
      if (!STATEMENT_START.test(literal)) continue;
      const shown = oneLine(literal);
      const drivingRefs = (literal.match(DRIVING_REF) ?? []).length + (literal.match(INTERPOLATED_FROM) ?? []).length;
      const filters = (literal.match(COMPANY_FILTER) ?? []).length;
      const isInsert = ANY_INSERT.test(literal);

      if (isInsert && !(INSERT_INTO.test(literal) && /\$1\b/.test(literal))) {
        add("query-without-company", `INSERT must list org_id first and fill it from $1: ${shown}`);
      }
      // An INSERT's own target isn't read, so only its SELECT part needs filters.
      const narrowLookup = file === DB_DOOR && !isInsert && /^\s*SELECT\s+org_id\s+FROM\b/i.test(literal) && BILLING_LOOKUP.test(literal);
      if (!isInsert && drivingRefs > 0 && filters < drivingRefs && !narrowLookup) {
        add(
          "query-without-company",
          `${drivingRefs} table read(s) but ${filters} \`org_id = $1\` filter(s); every FROM/UPDATE of a business table needs one: ${shown}`,
        );
      }
      if (isInsert && drivingRefs > 0 && filters < drivingRefs) {
        add("query-without-company", `the SELECT part of this INSERT reads a table without \`org_id = $1\`: ${shown}`);
      }
    }

    // Rule: logs hold codes and ids, never rows, SQL, parameters or connection strings.
    for (const call of consoleCalls(code)) {
      if (/\b(rows|sql|params|connectionString|DATABASE_URL|HYPERDRIVE)\b/.test(call) || /[,(]\s*(error|err|e)\s*\)\s*;?$/.test(call)) {
        add("data-in-logs", `logs something that can hold rows, SQL or secrets (log an error CODE instead): ${oneLine(call)}`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Migration rules

const CONNECTOR = "stockroom_app";
const TENANT_SETTING = /current_setting\(\s*'app\.tenant_id'\s*,\s*true\s*\)/i;

export function checkMigrations(files: Record<string, string>): Problem[] {
  const problems: Problem[] = [];
  const tenantTables = new Map<string, string>(); // table -> file that created it
  const enabled = new Set<string>();
  const forced = new Set<string>();

  for (const [file, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const add = (rule: string, detail: string) => problems.push({ file, rule, detail });
    for (const statement of sqlStatements(text)) {
      const shown = oneLine(statement);

      const created = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w.]+)\s*\(([\s\S]*)\)$/i.exec(statement);
      if (created && /\borg_id\b/i.test(created[2]!)) tenantTables.set(tableName(created[1]!), file);

      const rls = /^ALTER\s+TABLE\s+(?:ONLY\s+)?([\w.]+)\s+(ENABLE|FORCE|DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY$/i.exec(statement);
      if (rls) {
        const table = tableName(rls[1]!);
        const action = rls[2]!.toUpperCase().replace(/\s+/g, " ");
        if (action === "ENABLE") enabled.add(table);
        if (action === "FORCE") forced.add(table);
        if (action === "DISABLE") { enabled.delete(table); add("rls-turned-off", shown); }
        if (action === "NO FORCE") { forced.delete(table); add("rls-turned-off", shown); }
      }

      if (/^CREATE\s+POLICY\b/i.test(statement)) {
        if (!new RegExp(String.raw`\bTO\s+${CONNECTOR}\b`, "i").test(statement)) {
          add("policy-role", `a policy must name its role (TO ${CONNECTOR}); with no TO it applies to every role: ${shown}`);
        }
        if (/\b(?:USING|WITH\s+CHECK)\s*\(\s*true\s*\)/i.test(statement)) {
          add("policy-allows-all", `a policy with (true) opens the table to every company: ${shown}`);
        }
        const forCommand = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(statement)?.[1]?.toUpperCase() ?? "ALL";
        const using = /\bUSING\s*\(/i.test(statement);
        const check = /\bWITH\s+CHECK\s*\(/i.test(statement);
        if (forCommand !== "INSERT" && !using) add("policy-without-using", shown);
        if (["ALL", "INSERT", "UPDATE"].includes(forCommand) && !check) {
          add("policy-without-with-check", `a policy that allows writes must say WITH CHECK (which rows it may write): ${shown}`);
        }
        if (!TENANT_SETTING.test(statement)) {
          add("policy-company", `a policy must compare org_id with current_setting('app.tenant_id', true): ${shown}`);
        }
      }

      if (/\bSECURITY\s+DEFINER\b/i.test(statement)) add("security-definer", `runs with its owner's rights and skips RLS: ${shown}`);
      // Only BYPASSRLS given as a role attribute (also inside a DO block), not
      // NOBYPASSRLS or a read of pg_roles.rolbypassrls in a safety check.
      if (/\b(?:CREATE|ALTER)\s+(?:ROLE|USER)\b[^;]*\bBYPASSRLS\b/i.test(statement)) add("bypassrls", shown);
      if (/^GRANT\b[\s\S]*\bTRUNCATE\b/i.test(statement)) add("truncate", `RLS doesn't apply to TRUNCATE; never grant it: ${shown}`);
      if (/^GRANT\s+ALL\b/i.test(statement)) add("grant-all", `GRANT ALL includes TRUNCATE; grant only what's needed: ${shown}`);
      if (/^CREATE\s+(?:OR\s+REPLACE\s+)?MATERIALIZED\s+VIEW\b/i.test(statement)) {
        add("materialized-view", `stores a copy of rows with no RLS: ${shown}`);
      } else if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?VIEW\b/i.test(statement) && !/security_invoker\s*=\s*(true|on|1)/i.test(statement)) {
        add("view-without-security-invoker", `a view reads with its owner's rights unless security_invoker: ${shown}`);
      }
      if (/set_config\s*\([^)]*,\s*false\s*\)/i.test(statement)) add("company-set-connection-wide", shown);
    }
  }

  for (const [table, file] of tenantTables) {
    if (!enabled.has(table)) problems.push({ file, rule: "rls-not-enabled", detail: `${table} holds company rows but row level security is never ENABLEd` });
    if (!forced.has(table)) problems.push({ file, rule: "rls-not-forced", detail: `${table} holds company rows but row level security is never FORCEd` });
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Small text helpers

const tableName = (name: string) => (name.includes(".") ? name : `public.${name}`).toLowerCase();
const oneLine = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
};

/** SQL without comments, split into statements. Dollar-quoted bodies ($$ ... $$) stay whole. */
export function sqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  for (let i = 0; i < sql.length; i++) {
    const rest = sql.slice(i);
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      current += "\n";
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(rest);
    if (dollar) {
      const end = sql.indexOf(dollar[0], i + dollar[0].length);
      const stop = end === -1 ? sql.length : end + dollar[0].length;
      current += sql.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      current += sql.slice(i, j + 1);
      i = j;
      continue;
    }
    if (sql[i] === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
      continue;
    }
    current += sql[i];
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

/** TypeScript without // and /* comments (strings are kept as they are). */
function stripComments(code: string): string {
  let out = "";
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 1;
    } else if (c === '"' || c === "'" || c === "`") {
      const end = skipString(code, i);
      out += code.slice(i, end);
      i = end - 1;
    } else {
      out += c;
    }
  }
  return out;
}

/** The index just past the string or template literal that starts at `start`. */
function skipString(code: string, start: number): number {
  const quote = code[start];
  let i = start + 1;
  while (i < code.length) {
    const c = code[i]!;
    if (c === "\\") { i += 2; continue; }
    if (c === quote) return i + 1;
    if (quote === "`" && c === "$" && code[i + 1] === "{") {
      i = skipBraces(code, i + 1);
      continue;
    }
    i++;
  }
  return i;
}

/** From a `{`, the index just past its matching `}`, skipping nested strings. */
function skipBraces(code: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < code.length) {
    const c = code[i]!;
    if (c === '"' || c === "'" || c === "`") { i = skipString(code, i); continue; }
    if (c === "{") depth++;
    if (c === "}") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  return i;
}

/**
 * Every string and template literal in the code, as written (a template
 * keeps its ${...} parts as text). Literals nested inside ${...} are listed too.
 */
export function stringLiterals(text: string): string[] {
  const code = stripComments(text);
  const found: string[] = [];
  const scan = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const c = code[i]!;
      if (c !== '"' && c !== "'" && c !== "`") continue;
      const end = skipString(code, i);
      found.push(code.slice(i + 1, end - 1));
      if (c === "`") {
        // Look inside each ${...} for nested literals.
        for (let j = i + 1; j < end - 1; j++) {
          if (code[j] === "\\") { j++; continue; }
          if (code[j] === "$" && code[j + 1] === "{") {
            const close = skipBraces(code, j + 1);
            scan(j + 2, close - 1);
            j = close - 1;
          }
        }
      }
      i = end - 1;
    }
  };
  scan(0, code.length);
  return found;
}

/** The text of each console.log/info/warn/error/debug(...) call. */
function consoleCalls(code: string): string[] {
  const calls: string[] = [];
  const start = /\bconsole\.(?:log|info|warn|error|debug)\s*\(/g;
  for (let match = start.exec(code); match; match = start.exec(code)) {
    let depth = 0;
    let i = match.index + match[0].length - 1;
    for (; i < code.length; i++) {
      const c = code[i]!;
      if (c === '"' || c === "'" || c === "`") { i = skipString(code, i) - 1; continue; }
      if (c === "(") depth++;
      if (c === ")") { depth--; if (depth === 0) break; }
    }
    calls.push(code.slice(match.index, i + 1));
  }
  return calls;
}
