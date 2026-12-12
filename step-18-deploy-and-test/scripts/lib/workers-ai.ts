/**
 * Embeddings for the Node scripts: the same model the Worker uses
 * (@cf/baai/bge-m3), through the Workers AI REST API, or the deterministic
 * test embedder (no network).
 *
 * The REST API needs your account id and an API token with ONLY the
 * "Workers AI: Read" permission, in .env.workers-ai (git-ignored by .env.*):
 *   WORKERS_AI_ACCOUNT_ID=...
 *   WORKERS_AI_API_TOKEN=...
 * Not in .env: Wrangler loads .env too, and would try to deploy with a
 * token named CLOUDFLARE_API_TOKEN. The token is never printed.
 */
import { checkVectors, EMBEDDERS, testEmbedding, type EmbedderName } from "../../src/search/embedders.ts";

const BATCH = 50;

export function embedderFor(name: EmbedderName): (texts: string[]) => Promise<number[][]> {
  if (name === "test") return async (texts) => texts.map(testEmbedding);

  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) {
    throw new Error(
      "The bge-m3 embedder needs WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN (Workers AI: Read only) in .env.workers-ai. " +
        "Or pass --embedder=test for the offline test embedder.",
    );
  }
  return async (texts) => {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDERS["bge-m3"].model}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      if (!response.ok) throw new Error(`Workers AI refused the request (HTTP ${response.status}). Check the account id and the token's permission.`);
      const body = (await response.json()) as { result?: { data?: unknown } };
      vectors.push(...checkVectors(body.result?.data, batch.length));
    }
    return vectors;
  };
}

/** --embedder=test or --embedder=bge-m3 (the default for npm run embed). */
export function embedderArg(argv: string[], fallback: EmbedderName): EmbedderName {
  const arg = argv.find((a) => a.startsWith("--embedder="))?.split("=")[1];
  if (arg === undefined) return fallback;
  if (arg !== "test" && arg !== "bge-m3") throw new Error(`--embedder must be test or bge-m3, not ${arg}`);
  return arg;
}
