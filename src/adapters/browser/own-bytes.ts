/// <reference lib="dom" />

/** `data` as a chunk that fills its buffer, copied only when it does not: one engine writes the
 *  whole buffer behind a view. Copied by the constructor, since a subclass may make `slice` give
 *  another view. */
export const ownBytes = (data: Uint8Array): BufferSource =>
  (data.byteLength === data.buffer.byteLength ? data : new Uint8Array(data)) as BufferSource;
