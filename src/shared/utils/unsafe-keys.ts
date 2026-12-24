/** Object keys that reach a prototype. Never follow or write them from untrusted paths or values. */
export const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])

/** The first unsafe key at any depth of `value`, or undefined. */
export function findUnsafeKey(value: unknown, seen = new Set<object>()): string | undefined {
  if (!value || typeof value !== 'object' || seen.has(value)) return undefined
  seen.add(value)
  for (const [key, child] of Object.entries(value)) {
    const found = UNSAFE_KEYS.has(key) ? key : findUnsafeKey(child, seen)
    if (found) return found
  }
  return undefined
}
