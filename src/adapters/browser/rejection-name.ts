// Reads a rejection's `name` structurally rather than through `instanceof Error`, so a
// DOMException raised in another realm (a handle handed across a worker boundary) is
// still classified — the same posture the application layer takes on `data.code`.
export function rejectionName(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const name = (err as { readonly name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
}
