import { EMBEDDERS, testEmbedding, type Embedder, type EmbedderName } from "../../src/search/embedders.ts";

const BATCH_SIZE = 50;

export function parseEmbedder(argv: readonly string[], fallback: EmbedderName): Embedder {
  const index = argv.indexOf("--embedder");
  const name = index === -1 ? fallback : argv[index + 1];
  if (name !== "test" && name !== "bge-m3") {
    throw new Error("--embedder must be test or bge-m3");
  }
  return EMBEDDERS[name];
}

export async function embedTexts(
  texts: readonly string[],
  embedder: Embedder,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number[][]> {
  if (embedder.id === "test") return texts.map(testEmbedding);

  const accountId = env.WORKERS_AI_ACCOUNT_ID;
  const apiToken = env.WORKERS_AI_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error("WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN are required for bge-m3; load .env.workers-ai or use --embedder=test");
  }

  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${embedder.model}`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const json = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: number[][] } } | null;
    if (!response.ok || json?.success !== true || !json.result?.data || json.result.data.length !== batch.length) {
      throw new Error(`Workers AI embedding failed (HTTP ${response.status})`);
    }
    vectors.push(...json.result.data);
  }
  return vectors;
}
