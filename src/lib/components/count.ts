import { MAX_MESSAGE_COMPONENTS } from "./constants.js";

/**
 * Counts the components Discord charges against the 40-component V2
 * message budget. Every node carrying a numeric `type` counts once —
 * including Collapsible descendants and Menu Action Items — while
 * structural wrappers that are not components themselves (collapsible
 * items, overflow groups, media items, emoji objects) carry no `type`
 * and are not counted.
 */
export function countMessageComponents(components: readonly unknown[]): number {
  let count = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (typeof record.type === "number") count += 1;
    for (const value of Object.values(record)) {
      if (value !== null && typeof value === "object") walk(value);
    }
  };
  for (const component of components) walk(component);
  return count;
}

/** Throws when `components` would exceed the V2 per-message budget. */
export function assertMessageComponentLimit(components: readonly unknown[]): void {
  const count = countMessageComponents(components);
  if (count > MAX_MESSAGE_COMPONENTS) {
    throw new RangeError(
      `components-v2: message has ${count} components, exceeding the ${MAX_MESSAGE_COMPONENTS} limit`,
    );
  }
}
