#!/usr/bin/env bash
# check-architecture.sh: fails when a change crosses one of the boundaries in
# ARCHITECTURE.md. CI runs it on every push (npm run check:architecture).
#
# Each rule is a search: "this pattern may appear only in these files". A hit
# anywhere else prints the rule, the file and the line, and the script exits 1.
# It exits 2, never 0, if a folder it searches is missing or a search itself
# fails, so a renamed folder can't make every rule pass by finding nothing.
#
# WHAT IT CANNOT CATCH (a search reads text, it doesn't understand code):
#   - a rule broken indirectly: a helper in an allowed file that takes SQL or a
#     key from its caller and runs it, or a re-export of the driver;
#   - code built at run time: a key or a secret name assembled from pieces,
#     `env["BETTER" + "_AUTH_SECRET"]`, a dynamic import();
#   - a dangerous use inside an allowed file (forTenant itself could be wrong);
#   - comments: lines starting with //, /* or * are skipped, so commented-out
#     code is never reported, and code hidden after a comment marker is missed;
#   - anything the type checker, the tests and the cross-tenant suite are for.
# It is a tripwire for the common mistake, not a proof.

set -uo pipefail
cd "$(dirname "$0")/.." || exit 2

FOLDERS=(src src/db src/tenant src/tools src/auth src/security src/pages widgets)
for folder in "${FOLDERS[@]}"; do
  if [ ! -d "$folder" ]; then
    echo "check-architecture: folder '$folder' is missing. Update ARCHITECTURE.md and this script together." >&2
    exit 2
  fi
done

broken=0

# search PATTERN PATH...: matching lines as file:line:text, comment lines removed.
search() {
  local pattern=$1
  shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude-dir=node_modules --exclude-dir=dist -- "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "check-architecture: the search for /$pattern/ failed (grep exit $status): $out" >&2
    exit 2
  fi
  [ -z "$out" ] && return 0
  printf '%s\n' "$out" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(\*|//|/\*)' || true
}

# only_in RULE ALLOWED_FILES_REGEX PATTERN PATH...: the pattern may appear only in files matching the regex.
only_in() {
  local rule=$1 allowed=$2 pattern=$3
  shift 3
  local hit file line
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    file=${hit%%:*}
    line=$(printf '%s' "$hit" | cut -d: -f2)
    if ! [[ $file =~ $allowed ]]; then
      echo "BROKEN $rule"
      echo "  $file:$line: $(printf '%s' "$hit" | cut -d: -f3- | sed 's/^[[:space:]]*//' | cut -c1-120)"
      broken=$((broken + 1))
    fi
  done < <(search "$pattern" "$@")
}

# never RULE PATTERN PATH...: the pattern may not appear at all.
never() {
  local rule=$1 pattern=$2
  shift 2
  only_in "$rule" '^$' "$pattern" "$@"
}

# A1. Only src/db/ opens, commits or rolls back a transaction.
only_in "A1 only src/db/ opens a transaction" '^src/db/' '"(BEGIN|COMMIT|ROLLBACK)( READ ONLY)?"' src

# A2. Only src/db/client.ts sets the tenant (set_config).
only_in "A2 only src/db/client.ts sets the tenant (set_config)" '^src/db/client\.ts$' 'set_config' src

# A3. Only src/db/ imports the database driver.
only_in "A3 only src/db/ imports the database driver" '^src/db/' 'from "(pg|pg-[a-z-]+|postgres|@neondatabase/serverless)"|require\("pg"\)' src widgets

# A4. Durable Object names come only from tenantObjectName (src/tenant/keys.ts).
while IFS= read -r hit; do
  [ -z "$hit" ] && continue
  [[ $hit == *tenantObjectName* ]] && continue
  echo "BROKEN A4 Durable Object names are built only by tenantObjectName"
  echo "  $(printf '%s' "$hit" | cut -d: -f1-2): $(printf '%s' "$hit" | cut -d: -f3- | sed 's/^[[:space:]]*//' | cut -c1-120)"
  broken=$((broken + 1))
done < <(search '(idFromName|getByName)\(' src)
never "A4 Durable Object names are built only by tenantObjectName (no random or string ids)" '\.(idFromString|newUniqueId)\(' src

# A5. Only src/tenant/ reads or writes the KV cache (its keys come from tenantKey).
only_in "A5 only src/tenant/ uses the KV cache" '^src/tenant/' 'TENANT_CACHE\.' src

# A6. Secrets are read only where they are used.
only_in "A6 BETTER_AUTH_SECRET is read only by src/auth/ and the consent page" '^src/(auth/|pages/consent\.ts$)' 'env\.BETTER_AUTH_SECRET' src
only_in "A6 REQUEST_STATE_SECRET is read only by src/security/confirm.ts" '^src/security/confirm\.ts$' 'REQUEST_STATE_SECRET' src
only_in "A6 connection strings are read only by src/db/" '^src/db/' '\.connectionString\b' src

# A7. No tool input names a company or a user: they come only from the verified token.
never "A7 no tool schema has a company or user id field" '\b(org_?id|orgId|organization_?[iI]d|tenant_?[iI]d|user_?id|userId)[[:space:]]*:[[:space:]]*z\.' src/tools

# A8. Widgets run in the host's sandboxed iframe: they never import server code.
never "A8 widgets never import server code from src/" 'from "[^"]*(\.\./)+src/' widgets

# A10. Every tool gets the guard: tools are registered only in src/tools/, and
# createServer calls guardTools before it registers anything.
only_in "A10 tools are registered only in src/tools/ (and wrapped by src/security/guard.ts)" '^src/(tools/|security/guard\.ts$)' '\.(registerTool|registerAppTool)\(|registerAppTool\(server' src
guard_line=$(grep -nE '^[[:space:]]*guardTools\(server' src/server.ts | head -1 | cut -d: -f1)
first_register=$(grep -nE '^[[:space:]]*register[A-Za-z]+\(server' src/server.ts | head -1 | cut -d: -f1)
if [ -z "$guard_line" ]; then
  echo "BROKEN A10 createServer must call guardTools(server, tenant) before registering tools"
  echo "  src/server.ts: no guardTools(server, ...) call found"
  broken=$((broken + 1))
elif [ -n "$first_register" ] && [ "$first_register" -lt "$guard_line" ]; then
  echo "BROKEN A10 createServer must call guardTools(server, tenant) before registering tools"
  echo "  src/server.ts:$first_register: registers before guardTools (line $guard_line)"
  broken=$((broken + 1))
fi

if [ "$broken" -gt 0 ]; then
  echo
  echo "Architecture check FAILED: $broken line(s) cross a boundary in ARCHITECTURE.md."
  echo "Move the code behind the module that owns it, or change the rule in ARCHITECTURE.md in a SEPARATE commit first."
  exit 1
fi
echo "Architecture check passed: 9 search rules (A1 to A8, A10) over src/ and widgets/. A9 is checked by check:queries and the tests."
