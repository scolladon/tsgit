/// <reference lib="dom" />

interface StoredFile {
  readonly bytes: Uint8Array;
  readonly date: number;
}

/** Runs before a call such as `write f`, which it may hold back or make fail. */
type Before = (call: string) => Promise<void> | void;

type Chunk = Uint8Array | { readonly data: Uint8Array; readonly position: number };

const rejectionNamed = (name: string): { readonly name: string } => ({ name });

const joined = (...parts: ReadonlyArray<Uint8Array>): Uint8Array =>
  new Uint8Array(parts.flatMap((part) => [...part]));

/**
 * One directory of files that several pages share. An entry appears when it is created and its
 * bytes show when its writable closes. A `File` whose file was replaced reads the new bytes at the
 * old length, filled up with zeros, as one engine does. While a writable is open its entry is
 * neither moved, replaced nor removed; an abort lets go of it once it has ended. `directoryNames` are empty directories, which a removal
 * takes as it takes a file.
 */
export const sharedStore = (
  contents: Readonly<Record<string, Uint8Array>> = {},
  directoryNames: ReadonlyArray<string> = [],
) => {
  const files = new Map<string, StoredFile>();
  const directories = new Set(directoryNames);
  const open = new Map<string, number>();
  const calls: string[] = [];
  let date = 0;

  const put = (name: string, bytes: Uint8Array): void => {
    date += 1;
    files.set(name, { bytes, date });
  };
  const openAnother = (name: string, count: number): void => {
    open.set(name, (open.get(name) ?? 0) + count);
  };
  const assertClosed = (name: string): void => {
    if ((open.get(name) ?? 0) > 0) throw rejectionNamed('NoModificationAllowedError');
  };
  const stored = (name: string): StoredFile => {
    const file = files.get(name);
    if (file === undefined) throw rejectionNamed('NotFoundError');
    return file;
  };
  const bytesOf = (name: string): Uint8Array | undefined => files.get(name)?.bytes;

  /** The directory as one page reaches it: `before` runs for the calls of that page alone. */
  const page = (before: Before = () => undefined): FileSystemDirectoryHandle => {
    const enter = async (call: string): Promise<void> => {
      calls.push(call);
      await before(call);
    };
    const writableOf = (name: string, kept: Uint8Array) => {
      let pending = kept;
      let isOpen = true;
      const letGo = (): void => {
        if (isOpen) openAnother(name, -1);
        isOpen = false;
      };
      return {
        write: async (chunk: Chunk) => {
          await enter(`write ${name}`);
          pending =
            chunk instanceof Uint8Array
              ? joined(pending, chunk)
              : joined(pending.slice(0, chunk.position), chunk.data);
        },
        close: async () => {
          await enter(`close ${name}`);
          stored(name);
          letGo();
          put(name, pending);
        },
        abort: async () => {
          await enter(`abort ${name}`);
          letGo();
        },
      };
    };
    const handleOf = (name: string) => ({
      getFile: async () => {
        await enter(`getFile ${name}`);
        const seen = stored(name);
        return {
          size: seen.bytes.length,
          lastModified: seen.date,
          arrayBuffer: async () => {
            await enter(`arrayBuffer ${name}`);
            const bytes = new Uint8Array(seen.bytes.length);
            bytes.set(stored(name).bytes.subarray(0, bytes.length));
            return bytes.buffer;
          },
        };
      },
      createWritable: async (options?: { readonly keepExistingData?: boolean }) => {
        await enter(`createWritable ${name}`);
        const { bytes } = stored(name);
        openAnother(name, 1);
        return writableOf(name, options?.keepExistingData === true ? bytes : new Uint8Array());
      },
      move: async (_directory: unknown, leaf: string) => {
        await enter(`move ${name}`);
        assertClosed(name);
        assertClosed(leaf);
        const moved = stored(name);
        files.delete(name);
        files.set(leaf, moved);
      },
    });
    const getFileHandle = async (name: string, options?: { readonly create?: boolean }) => {
      await enter(`getFileHandle ${name}`);
      if (directories.has(name)) throw rejectionNamed('TypeMismatchError');
      if (options?.create === true && !files.has(name)) put(name, new Uint8Array());
      stored(name);
      return handleOf(name);
    };
    const getDirectoryHandle = async (name: string) => {
      await enter(`getDirectoryHandle ${name}`);
      if (files.has(name)) throw rejectionNamed('TypeMismatchError');
      if (!directories.has(name)) throw rejectionNamed('NotFoundError');
      return {};
    };
    const removeEntry = async (name: string): Promise<void> => {
      await enter(`removeEntry ${name}`);
      if (directories.delete(name)) return;
      assertClosed(name);
      stored(name);
      files.delete(name);
    };
    return {
      getFileHandle,
      getDirectoryHandle,
      removeEntry,
    } as unknown as FileSystemDirectoryHandle;
  };

  for (const [name, bytes] of Object.entries(contents)) put(name, bytes);
  return { page, calls, put, bytesOf };
};
