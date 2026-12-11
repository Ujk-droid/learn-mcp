import type { McpServer, Resource } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { SHARED_SKILLS } from "../../skills/dist/skills";
import type { TenantContext } from "../tenant/context";
import { getPlaybook, PLAYBOOK_DESCRIPTION, renderPlaybook } from "./playbook";

/**
 * Step 10: Skills over MCP (io.modelcontextprotocol/skills, book lesson 20.11).
 *
 * Two skills, both under skill://stockroom/:
 *   - monthly-sales-review: SHARED, the same files for every company
 *     (skills/monthly-sales-review/, bundled by scripts/build-skills.ts);
 *   - company-playbook: built for THE CALLER'S company from its row in
 *     Neon. It is listed for EVERY signed-in caller, even before an admin
 *     writes a playbook (then it says there is none yet), so clients that
 *     load skills from the list always see it.
 *
 * Both are advertised twice, because clients discover skills either way:
 * in skills/list (the extension's own method) and in resources/list (one
 * entry per SKILL.md, through listResources).
 *
 * The source is built per request from the verified tenant (createServer),
 * so no list, entry or file can come from another company, and no company
 * or user id is ever taken from the request. Nothing is kept between
 * requests. The shared skill needs no database; this company's playbook
 * is read from Neon only when a request needs it.
 *
 * Every answer is marked cacheScope "private": the list differs from one
 * company to the next, so no shared cache may hand it to anyone else. The
 * client binds its approval to each file's sha256 digest, so a changed
 * playbook gets a new digest and the client asks the user again.
 */
const PREFIX = "stockroom";
const BASE = `skill://${PREFIX}/`;
export const SKILL_URIS = {
  monthlySalesReview: `${BASE}monthly-sales-review/SKILL.md`,
  companyPlaybook: `${BASE}company-playbook/SKILL.md`,
} as const;

/** How long a client may reuse an answer before asking again (ms): short, so a playbook change shows up soon. */
const TTL_MS = 60_000;

const PLAYBOOK = "company-playbook";

/** Splits skill://stockroom/<skill>/<path> into its skill name and file path. */
function parse(uri: string): { name: string; path: string } | undefined {
  if (!uri.startsWith(BASE)) return undefined;
  const [name, ...path] = uri.slice(BASE.length).split("/");
  return name ? { name, path: path.join("/") } : undefined;
}

/** The shared skills' entries: the same for every company, built from the bundled files without the database. */
const sharedEntries = () =>
  Promise.all(Object.keys(SHARED_SKILLS).sort().map((name) => skillEntry(`${PREFIX}/${name}`, SHARED_SKILLS[name]!)));

function sourceFor(tenant: TenantContext): SkillSource {
  // This company's playbook files, read from Neon at most once per request,
  // and only when a request needs them (a list, or a company-playbook URI).
  // No playbook yet still gives a SKILL.md (renderPlaybook(null)).
  let playbookFiles: Promise<Record<string, string>> | undefined;
  const playbookOnce = () =>
    (playbookFiles ??= getPlaybook(tenant).then((playbook): Record<string, string> => ({ "SKILL.md": renderPlaybook(playbook) })));

  // skillEntry computes each file's sha256 digest and size and checks the frontmatter.
  const playbookEntry = async () => skillEntry(`${PREFIX}/${PLAYBOOK}`, await playbookOnce());

  const allEntries = async () => {
    const [shared, playbook] = await Promise.all([sharedEntries(), playbookEntry()]);
    return [playbook, ...shared];
  };

  return {
    async list() {
      return { skills: await allEntries() };
    },
    // resources/list: each skill's SKILL.md, the way the SDK's own catalog
    // lists them. WITHOUT the database: the playbook's entry (URI, name,
    // description) is the same for every company, so the list never fails
    // when Neon is unreachable, and the widgets listed beside it stay
    // available. Its size is left out (it is optional), because only the
    // company's own text knows it; skills/list and resources/read give the
    // exact digest and bytes.
    async listResources(): Promise<Resource[]> {
      const playbook: Resource = { uri: SKILL_URIS.companyPlaybook, name: PLAYBOOK, description: PLAYBOOK_DESCRIPTION, mimeType: "text/markdown" };
      const shared = (await sharedEntries()).map((skill) => ({
        uri: skill.uri,
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
        mimeType: "text/markdown",
        size: new TextEncoder().encode(SHARED_SKILLS[skill.frontmatter.name]?.["SKILL.md"] ?? "").length,
      }));
      return [playbook, ...shared];
    },
    async get(uri) {
      const entries = parse(uri)?.name === PLAYBOOK ? [await playbookEntry()] : await sharedEntries();
      return entries.find((skill) => skill?.uri === uri);
    },
    async read(uri) {
      const parts = parse(uri);
      if (!parts) return undefined;
      const files = parts.name === PLAYBOOK ? await playbookOnce() : SHARED_SKILLS[parts.name];
      const text = files?.[parts.path];
      if (text === undefined) return undefined;
      return { text, mimeType: parts.path.endsWith(".md") ? "text/markdown" : "text/plain" };
    },
  };
}

/** Serves this caller's skills on this request's server. Must run before the server connects. */
export function attachSkills(server: McpServer, tenant: TenantContext): void {
  new SkillsExtension({ source: sourceFor(tenant), baseUri: "skill://", cacheHint: { ttlMs: TTL_MS, cacheScope: "private" } }).attach(server);
}
