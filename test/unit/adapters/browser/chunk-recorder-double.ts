/// <reference lib="dom" />
import type { BrowserFileSystem } from '../../../../src/adapters/browser/browser-file-system.js';

type Chunk = Uint8Array | { readonly data: Uint8Array };

interface ChunkWriter {
  readonly name: string;
  readonly invoke: (sut: BrowserFileSystem, data: Uint8Array) => Promise<unknown>;
}

const inOneChunk = async function* (data: Uint8Array) {
  yield data;
};

/** Every member that hands bytes of its caller to a writable. */
export const CHUNK_WRITERS: ReadonlyArray<ChunkWriter> = [
  { name: 'write', invoke: (sut, data) => sut.write('f', data) },
  { name: 'writeStream', invoke: (sut, data) => sut.writeStream('f', inOneChunk(data)) },
  { name: 'append', invoke: (sut, data) => sut.append('f', data) },
  { name: 'writeExclusive', invoke: (sut, data) => sut.writeExclusive('f', data) },
];

/** A root that holds nothing, and the bytes each writable it opens is handed. */
export const chunkRecorder = () => {
  const handed: Uint8Array[] = [];
  let isCreated = false;
  const handle = {
    getFile: async () => ({ size: 0, lastModified: 1 }),
    createWritable: async () => ({
      write: async (chunk: Chunk) => {
        handed.push(chunk instanceof Uint8Array ? chunk : chunk.data);
      },
      close: async () => undefined,
    }),
  };
  const getFileHandle = async (_name: string, options: { readonly create: boolean }) => {
    isCreated ||= options.create;
    if (!isCreated) throw { name: 'NotFoundError' };
    return handle;
  };
  return { root: { getFileHandle } as unknown as FileSystemDirectoryHandle, handed };
};
