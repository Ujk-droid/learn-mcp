import { env } from "cloudflare:workers";
import { checkVectors, EMBEDDERS, embedderName, testEmbedding, type EmbedderInfo } from "./embedders";

/**
 * The Worker's embed(): texts in, one 1,024-number vector per text out.
 *
 * - In production it calls @cf/baai/bge-m3 through the AI binding, in
 *   batches, and refuses any answer that isn't one 1,024-number vector per text.
 * - With EMBEDDER=test (the tests, see vitest.config.ts) it uses the
 *   deterministic offline embedder instead, so tests need no network.
 *
 * It logs counts only, never the texts: a question or a policy rule can
 * hold anything a user typed.
 */

/** Texts per call to Workers AI. Keeps one request small; a document has at most 50 rules. */
const BATCH = 50;

/** Which embedder this Worker uses, with its model name and threshold. */
export function currentEmbedder(): EmbedderInfo {
  return EMBEDDERS[embedderName(env.EMBEDDER)];
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (embedderName(env.EMBEDDER) === "test") return texts.map(testEmbedding);

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    try {
      const result = await env.AI.run("@cf/baai/bge-m3", { text: batch });
      vectors.push(...checkVectors((result as { data?: unknown }).data, batch.length));
    } catch (error) {
      console.error("Embedding failed", { texts: batch.length, name: (error as Error).name });
      throw new EmbeddingUnavailableError();
    }
  }
  return vectors;
}

/** Workers AI couldn't embed the text. Tools turn this into a recoverable tool error. */
export class EmbeddingUnavailableError extends Error {
  constructor() {
    super("The search service is unavailable right now. Try again in a moment.");
  }
}
