/** Splitting event lists into messages / records of bounded size. */

const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** Consecutive groups of `events`, each at most `maxBytes` of JSON (an event larger than that alone). */
export function splitBySize<T>(events: readonly T[], maxBytes: number): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let bytes = 2; // the brackets of the JSON array
  for (const event of events) {
    const size = jsonBytes(event) + 1; // and its comma
    if (current.length > 0 && bytes + size > maxBytes) {
      groups.push(current);
      current = [];
      bytes = 2;
    }
    current.push(event);
    bytes += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}
