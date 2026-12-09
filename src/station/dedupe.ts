import { sha256 } from "../wire/frames.js";

/**
 * Deterministic canonical rendering for review records. Object keys are sorted
 * so that two encodings of the same parsed member compare equal even when the
 * original JSON text ordered fields differently.
 */
export function canonicalValue(value: unknown): string {
  if (value === undefined) {
    // Optional review fields can be absent in memory; normalize them so two
    // structurally identical reviews canonicalize to the same text.
    return "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalValue).join(",") + "]";
  }
  if (value && typeof value === "object") {
    return "{" + Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => JSON.stringify(key) + ":" + canonicalValue(child))
      .join(",") + "}";
  }
  const token = JSON.stringify(value);
  if (token === undefined) {
    throw new Error("invalid value in review record");
  }
  return token;
}

/** Stable identity of member *content*, independent of the wire encoding. */
export function contentKey(value: unknown): string {
  return sha256(canonicalValue(value));
}
