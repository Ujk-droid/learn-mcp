/**
 * The two embedders this step knows, and the checks every embedding passes.
 *
 * An EMBEDDING is a list of numbers that stands for the meaning of a text.
 * Two texts with similar meanings get lists that point in similar
 * directions, and the COSINE DISTANCE between them (pgvector's `<=>`) is
 * small. We report `similarity = 1 - distance`: 1 means "same direction".
 *
 * - bge-m3 (`@cf/baai/bge-m3` on Workers AI): the real model, 1,024 numbers.
 *   The Worker calls it through the AI binding (embed.ts); the Node scripts
 *   call the same model through the Workers AI REST API.
 * - test: a deterministic, offline stand-in for unit tests and CI. It turns
 *   each word into one of 1,024 buckets, so texts that share words point the
 *   same way. Good enough to test plumbing, isolation and abstention, NOT
 *   to judge retrieval quality: it knows words, not meaning.
 *
 * WHY THE SAME MODEL: a question and a passage can only be compared if the
 * same model made both embeddings. Two models put meanings in different
 * places, so "nearest" across models is noise. Every stored embedding
 * records its model, and every search asks only for rows made by the model
 * it used for the question.
 *
 * Pure code: no Workers or Node imports, so the Worker, the Node scripts and
 * the tests all share it.
 */

export const DIMENSIONS = 1024;

export interface EmbedderInfo {
  /** Stored with every embedding, and matched by every search. */
  model: string;
  /**
   * The lowest similarity that still counts as an answer. Below it, a
   * search ABSTAINS: it returns nothing and says the policies don't cover
   * the question, instead of quoting the least-bad passage.
   * Tuned with `npm run eval:retrieval` (see NOTES.md for the chosen value).
   */
  threshold: number;
}

export const EMBEDDERS = {
  // 0.55 from `npm run eval:retrieval`: 10/10 found in the top 3 and 2/2
  // correct abstentions (every threshold from 0.50 to 0.65 scored perfectly).
  "bge-m3": { model: "@cf/baai/bge-m3", threshold: 0.55 },
  test: { model: "test-hash-v1", threshold: 0.3 },
} as const satisfies Record<string, EmbedderInfo>;

export type EmbedderName = keyof typeof EMBEDDERS;

/** Reads the EMBEDDER setting. Anything other than "test" means the real model. */
export const embedderName = (setting: string | undefined): EmbedderName => (setting === "test" ? "test" : "bge-m3");

/**
 * Fails loudly unless there is exactly one vector per text, each with exactly
 * 1,024 finite numbers. A short or broken vector stored now would make every
 * later search quietly wrong, so we refuse it here. Never logs the texts.
 */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedding failed: expected ${expected} vector(s), got ${Array.isArray(vectors) ? vectors.length : "none"}`);
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding failed: vector ${i} doesn't have ${DIMENSIONS} finite numbers`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, e.g. "[0.1,0.2,...]", passed as a query PARAMETER (never pasted into SQL). */
export const toVectorLiteral = (vector: readonly number[]): string => `[${vector.join(",")}]`;

// ---------------------------------------------------------------------------
// The test embedder

/** Small words that carry no meaning on their own. */
const STOP_WORDS = new Set(
  ("a an and are as at be by can do does for from has have how i if in is it its may of on or our so than that the their " +
    "them then there they this to up us we what when where which who will with you your").split(" "),
);

/** A crude stem, so "discounts" and "discount", "returned" and "return" share a bucket. */
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

/** FNV-1a: a fast, stable string hash (the same everywhere, every run). */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** One text to 1,024 numbers, deterministically. Unit length, so cosine distance works as with a real model. */
export function testEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9%]+/g) ?? [];
  for (const word of words) {
    if (STOP_WORDS.has(word)) continue;
    vector[hash(stem(word)) % DIMENSIONS]! += 1;
  }
  const length = Math.hypot(...vector);
  // An empty text still gets a valid vector (pgvector refuses all zeros for cosine).
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}
