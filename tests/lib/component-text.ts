/**
 * Test helper: collect every human-readable string out of a Components V2
 * payload tree (`content`, `label`, `description` fields, recursively).
 */
export function collectComponentText(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const entry of node) collectComponentText(entry, out);
    return out;
  }
  if (node === null || typeof node !== "object") return out;
  const record = node as Record<string, unknown>;
  for (const key of ["content", "label", "description"] as const) {
    const value = record[key];
    if (typeof value === "string") out.push(value);
  }
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === "object") collectComponentText(value, out);
  }
  return out;
}
