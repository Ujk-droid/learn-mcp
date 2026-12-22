export const DIMENSIONS = 1024;

export const EMBEDDERS = {
  test: { id: "test", model: "test-hash-1024", dimensions: DIMENSIONS, threshold: 0.25 },
  "bge-m3": { id: "bge-m3", model: "@cf/baai/bge-m3", dimensions: DIMENSIONS, threshold: 0.58 },
} as const;

export type EmbedderName = keyof typeof EMBEDDERS;
export interface Embedder {
  id: EmbedderName;
  model: string;
  dimensions: number;
  threshold: number;
}

const STOP_WORDS = new Set(
  ("a an and are as at be by can do does for from has have how i if in is it its may of on or our so than that the their " +
    "them then there they this to up us we what when where which who will with you your").split(" "),
);

function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

const tokensOf = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z0-9%]+/g) ?? [])
    .filter((token) => !STOP_WORDS.has(token))
    .map(stem);

const hashOf = (token: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

export function testEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const token of tokensOf(text)) vector[hashOf(token) % DIMENSIONS]! += 1;
  const norm = Math.hypot(...vector);
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((value) => Number((value / norm).toFixed(6)));
}

export function checkVectors(vectors: readonly (readonly number[])[], label: string): void {
  for (const vector of vectors) {
    if (vector.length !== DIMENSIONS || vector.some((value) => !Number.isFinite(value))) {
      throw new Error(`${label} produced an invalid embedding`);
    }
  }
}

export function toVectorLiteral(vector: readonly number[]): string {
  checkVectors([vector], "vector");
  return `[${vector.join(",")}]`;
}
