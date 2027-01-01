/** Metadata returned by stat operations. */
export interface FileStat {
  readonly ctimeMs: number;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  /** Nanosecond-precision ctime. Populated by Node adapter (fs.stat({ bigint: true })). Undefined on platforms without ns support. */
  readonly ctimeNs?: bigint;
  /** Nanosecond-precision mtime. Populated by Node adapter. Undefined on platforms without ns support. */
  readonly mtimeNs?: bigint;
}

/** A single entry from a directory listing. */
export interface DirEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

/**
 * Minimal subset of Node's `fs/promises` FileHandle. Returned by `openWithNoFollow`.
 *
 * Lifetime: callers MUST `close()` the handle in a `finally` block. Holding handles open
 * across async boundaries can leak file descriptors on Node — keep usage tight.
 */
export interface FileHandle {
  /** Read up to `length` bytes into `buffer` at `offset` (in the buffer). */
  readonly read: (
    buffer: Uint8Array,
    offset: number,
    length: number,
    position?: number,
  ) => Promise<number>;
  /** Write the buffer to the file. */
  readonly write: (buffer: Uint8Array) => Promise<void>;
  /** Stat the open file (cheap — uses fstat on Node). */
  readonly stat: () => Promise<FileStat>;
  /** Release the underlying file descriptor. Idempotent — safe to call twice. */
  readonly close: () => Promise<void>;
}

/** Creation options for a regular-file write. */
export interface WriteOptions {
  /**
   * Permission bits used when the write creates the file (git's 0o666 or 0o777); the platform
   * applies the process umask. Ignored when the file exists, and by adapters without permission bits.
   */
  readonly mode?: number;
}

export interface FileSystem {
  /**
   * Whether a path can hold a byte that is not UTF-8. Such a byte is written in a path as an
   * escape: the lone surrogate `U+DC00` plus the byte, so `0xE9` is `U+DCE9`. When `true`,
   * every member takes a path in which an escape stands for its byte, and `readdir` returns
   * such a name with its escape. OPTIONAL: an adapter that leaves it out, or sets `false`, is
   * never given a ref path built from such a name.
   */
  readonly holdsRawBytes?: boolean;

  /** Read entire file as bytes. Throws FILE_NOT_FOUND if not found. */
  readonly read: (path: string) => Promise<Uint8Array>;

  /** Read a byte slice from a file at the given offset. Throws FILE_NOT_FOUND if not found. */
  readonly readSlice: (path: string, offset: number, length: number) => Promise<Uint8Array>;

  /** Read entire file as UTF-8 string. Throws FILE_NOT_FOUND if not found. */
  readonly readUtf8: (path: string) => Promise<string>;

  /**
   * Write bytes to file, creating parent directories as needed. Overwrites a regular file;
   * refuses a directory or a symbolic link at the leaf with PERMISSION_DENIED. Resolves the
   * written file's stat (Node: `fstat` of the open descriptor).
   */
  readonly write: (path: string, data: Uint8Array, options?: WriteOptions) => Promise<FileStat>;

  /**
   * Stream bytes to file from an async source, creating parent directories as needed. Overwrites
   * a regular file; refuses a directory or a symbolic link at the leaf with PERMISSION_DENIED.
   * Writes bytes verbatim. A refused write may already have consumed the source: the memory
   * adapter buffers it before writing, while Node refuses at the open — a single-use source is
   * not reusable after a refusal on either. Resolves the written file's stat, as `write` does.
   */
  readonly writeStream: (
    path: string,
    source: AsyncIterable<Uint8Array>,
    options?: WriteOptions,
  ) => Promise<FileStat>;

  /**
   * Write bytes to file. Fails with FILE_EXISTS if anything already occupies `path` — a regular
   * file, a directory (empty or not), or a symbolic link, including a dangling one (exclusive
   * create).
   *
   * Contract obligations:
   * - **Parent-directory creation:** the adapter MUST ensure parent directories exist before the
   *  exclusive write. Equivalent to `mkdir -p dirname(path)` before `open(path, O_EXCL)`. If the
   *  parent is removed between the implicit mkdir and the open (e.g. concurrent `git gc` prunes
   *  the fanout), the adapter retries once: re-create the parent, re-attempt the open. On a second
   *  ENOENT the error propagates as FILE_NOT_FOUND.
   * - **Symlink-safe ancestor check:** the adapter MUST reject writes where any ancestor directory
   *  of `path` is a symbolic link whose resolved target is outside the containment root. This
   *  closes the attack where an attacker replaces `objects/xx/` with a symlink pointing elsewhere.
   *  Implementation: lstat-walk the ancestor chain, or use `openat`-style relative opens.
   * - **Ancestor obligation:** a non-directory occupying an ancestor segment of `path` also
   *  refuses. The code at the immediate parent is adapter-dependent (Node reports FILE_EXISTS,
   *  matching its own `mkdir -p`'s EEXIST; the memory adapter reports NOT_A_DIRECTORY carrying
   *  the ancestor path); every deeper ancestor reports NOT_A_DIRECTORY on both.
   * - **One winner:** calls at once on one path, from any context that shares the store, MUST
   *  leave one winner. In the browser adapter a refused call also finds the file as the winner
   *  wrote it; Node creates, then writes.
   */
  readonly writeExclusive: (path: string, data: Uint8Array) => Promise<void>;

  /**
   * Write UTF-8 string to file, creating parent directories as needed. Overwrites a regular
   * file; refuses a directory or a symbolic link at the leaf with PERMISSION_DENIED.
   */
  readonly writeUtf8: (path: string, content: string) => Promise<void>;

  /**
   * Append bytes to a file, creating parent directories and the file as
   * needed. Never reads or re-encodes what the file already holds. Refuses a
   * directory or a symbolic link at the leaf with PERMISSION_DENIED. Atomic
   * per call for line-sized writes (relies on `O_APPEND`).
   */
  readonly append: (path: string, data: Uint8Array) => Promise<void>;

  /** Check if path exists. */
  readonly exists: (path: string) => Promise<boolean>;

  /** Get file/directory metadata. Throws FILE_NOT_FOUND if not found. Follows symlinks. */
  readonly stat: (path: string) => Promise<FileStat>;

  /** Get file/directory metadata. Throws FILE_NOT_FOUND if not found. Does NOT follow symlinks. */
  readonly lstat: (path: string) => Promise<FileStat>;

  /**
   * Whether any entry occupies `path`, a symbolic link included: the leaf is never followed, so a
   * dangling link counts. Resolves `false` exactly where `lstat` refuses FILE_NOT_FOUND, and
   * rejects with every other refusal `lstat` raises. OPTIONAL: a presence probe that spends no
   * refusal on an absent path. A caller that finds it absent calls `lstat` and reads
   * FILE_NOT_FOUND as absence, which answers identically.
   */
  readonly lexists?: (path: string) => Promise<boolean>;

  /**
   * Get file/directory metadata without following symlinks, exactly as {@link lstat} does,
   * except that it resolves `undefined` exactly where `lstat` refuses FILE_NOT_FOUND — every
   * other refusal `lstat` raises still rejects. OPTIONAL: a miss probe that spends no refusal on
   * a path that is usually absent (`omitting the method changes cost, never the answer`). A
   * caller that finds it absent calls `lstat` and reads FILE_NOT_FOUND as absence, which answers
   * identically.
   */
  readonly tryLstat?: (path: string) => Promise<FileStat | undefined>;

  /**
   * {@link tryLstat} blind to WHY nothing is reachable: resolves `undefined` wherever `lstat`
   * refuses FILE_NOT_FOUND or NOT_A_DIRECTORY, and rejects with every other refusal `lstat`
   * raises. OPTIONAL: the cheapest miss probe, for a caller whose answer is the same whichever
   * cause it was — telling them apart can cost a second call. A caller that finds it absent
   * calls `tryLstat` (or `lstat`) and reads either refusal as the miss, which answers identically.
   */
  readonly lstatIfReachable?: (path: string) => Promise<FileStat | undefined>;

  /**
   * Whether an entry is reachable at `path`, answered synchronously: `true` where {@link lstat}
   * succeeds, `false` wherever it refuses for any reason, `undefined` when this call cannot be
   * answered synchronously (an adapter that still has to resolve its roots asynchronously). It
   * builds no refusal for a miss, so a caller probing many mostly-absent paths pays the syscall
   * alone. OPTIONAL: an adapter that cannot block omits it, and the caller asks
   * {@link lstatIfReachable} or {@link lstat} instead, which answers identically.
   */
  readonly lstatReachableSync?: (path: string) => boolean | undefined;

  /**
   * Read entire file as a UTF-8 string, exactly as {@link readUtf8} does, except that it
   * resolves `undefined` exactly where `readUtf8` refuses FILE_NOT_FOUND — every other refusal
   * `readUtf8` raises still rejects, a directory included. OPTIONAL: a miss probe that spends no
   * refusal on a path that is usually absent. A caller that finds it absent calls `readUtf8` and
   * reads FILE_NOT_FOUND as absence, which answers identically.
   */
  readonly tryReadUtf8?: (path: string) => Promise<string | undefined>;

  /** List directory entries. Throws NOT_A_DIRECTORY if not a directory, FILE_NOT_FOUND if absent. */
  readonly readdir: (path: string) => Promise<ReadonlyArray<DirEntry>>;

  /**
   * List directory entries exactly as {@link readdir} does, in the order the operating system
   * returns them (the order git's own `readdir` sees) instead of the adapter's. Same refusals as
   * `readdir`. OPTIONAL: a caller whose result depends on that order reads through it and falls
   * back to `readdir` for an adapter without it.
   */
  readonly readdirInOsOrder?: (path: string) => Promise<ReadonlyArray<DirEntry>>;

  /**
   * Create directory and all parents. No-op if a directory (or a symlink to one) already holds
   * the leaf; a regular file (or a symlink to one) holding it refuses FILE_EXISTS, as POSIX mkdir
   * reports EEXIST.
   */
  readonly mkdir: (path: string) => Promise<void>;

  /** Remove file or empty directory. Throws FILE_NOT_FOUND if not found. */
  readonly rm: (path: string) => Promise<void>;

  /**
   * Remove an EMPTY directory in one platform call, as POSIX `rmdir` does: nothing is followed,
   * so a symbolic link (to a directory or not) and a file refuse NOT_A_DIRECTORY and stay in
   * place; a non-empty directory refuses DIRECTORY_NOT_EMPTY; an absent path refuses
   * FILE_NOT_FOUND. OPTIONAL: a caller that finds it absent falls back to {@link rm}, which
   * removes the same empty directory at the cost of extra platform calls when it fails.
   */
  readonly rmdir?: (path: string) => Promise<void>;

  /**
   * Rename `src` to `dst`. Atomic where the platform supports it (Node: yes on POSIX;
   * Browser OPFS: no — emulated as read + write + rm, caller must tolerate partial
   * failure between steps). Both paths must be on the same logical root.
   * `src === dst` is a no-op on every adapter once `src` exists — an absent `src` is still
   * refused with FILE_NOT_FOUND. On the node and memory adapters, on every platform: a
   * non-directory source refuses a directory destination with PERMISSION_DENIED — the node
   * adapter on linux excepted, where a destination that is one of the source's own ancestors
   * reports DIRECTORY_NOT_EMPTY instead because POSIX does not order the two checks (the memory
   * adapter reports PERMISSION_DENIED there too); a directory
   * source refuses a non-directory destination with NOT_A_DIRECTORY and a non-empty directory
   * destination with DIRECTORY_NOT_EMPTY; an empty directory destination is replaced — in one
   * step where the platform's own rename honours these rules, and on Windows in two, where the
   * node adapter removes the empty destination and then renames, recreating it (with default,
   * parent-inherited permissions) on a best-effort basis if that rename then fails. Every refusal
   * above carries `data.path === src`; renaming
   * a directory onto a destination inside itself is refused with UNSUPPORTED_OPERATION, a
   * variant that carries no `path`. A regular file on the source's ancestor chain refuses
   * NOT_A_DIRECTORY (the node adapter on Windows: FILE_NOT_FOUND, as a different resolution step
   * fails first). A regular file, or a symlink to one, at the destination's immediate parent
   * refuses FILE_EXISTS on the node adapter and NOT_A_DIRECTORY elsewhere; a dangling symlink
   * there, FILE_NOT_FOUND on the node adapter and NOT_A_DIRECTORY on memory; higher up the
   * destination's chain, NOT_A_DIRECTORY everywhere — each changing nothing. Their `path` names
   * `src` or `dst` by adapter and platform (node: `src` at the immediate parent or through a
   * dangling symlink, else `dst` on POSIX and `src` on Windows; memory and browser: the path
   * whose chain is blocked), so callers must not branch on it. The browser adapter's
   * emulation moves files only: a directory source reports
   * FILE_NOT_FOUND (a directory `src === dst` included), a directory destination reports
   * PERMISSION_DENIED carrying `dst`, and no directory is replaced.
   */
  readonly rename: (src: string, dst: string) => Promise<void>;

  /**
   * Rename `src` over `dst` as a single atomic replace. OPTIONAL: present only
   * where the platform can guarantee that no observer ever sees an intermediate
   * state. Node (`rename(2)`) and memory (synchronous map surgery inside one
   * event-loop turn) provide it; OPFS has no rename and no atomic replace, so the
   * browser adapter omits it. Omission is a documented answer, not an oversight:
   * a lock-file protocol that finds this absent must take its own degraded path
   * rather than assuming `rename` is safe to commit through.
   * Inherits every `rename` refusal above by delegation. Atomic for every arrangement on a
   * platform whose own rename honours the kind rules, and for every non-replacing arrangement
   * everywhere: the guard only inspects, and the single entry-moving mutation is the `rename`
   * (the destination's parent chain is created first, as it is for every write surface). The one
   * exception is the emulated empty-directory replacement on Windows, which is a removal
   * followed by a rename; a destination filled before the removal runs makes the removal fail
   * and the caller sees DIRECTORY_NOT_EMPTY — the refusal the arrangement would have produced
   * anyway — and a rename that fails after the removal has the empty destination recreated on
   * a best-effort basis.
   */
  readonly atomicRename?: (src: string, dst: string) => Promise<void>;

  /**
   * Rename the directory `src`, its whole subtree included (empty subdirectories and entries the
   * caller never listed), to `dst` in one platform step: either every entry moves or none does.
   * Refusals are `rename`'s, by delegation; a `dst` inside `src` (an alias by case folding
   * included) refuses UNSUPPORTED_OPERATION and moves nothing. OPTIONAL: present only where the
   * platform renames a directory natively. Node and memory provide it; OPFS cannot rename a
   * directory, so the browser adapter omits it, and a caller that finds it absent moves the
   * subtree entry by entry and must tolerate a partial move.
   */
  readonly renameDirectory?: (src: string, dst: string) => Promise<void>;

  /** Read the target of a symbolic link. Throws FILE_NOT_FOUND if not a symlink. */
  readonly readlink: (path: string) => Promise<string>;

  /** Create a symbolic link. Creates parent directories as needed. */
  readonly symlink: (target: string, path: string) => Promise<void>;

  /** Set file permissions. No-op on platforms without permission support (OPFS). */
  readonly chmod: (path: string, mode: number) => Promise<void>;

  /**
   * Set an existing entry's access and modification times to the current time — git's
   * `utime(path, NULL)`. Never creates the entry. Refuses a symbolic-link leaf with
   * PERMISSION_DENIED (no portable no-follow utime exists — the `chmod` posture), a missing
   * entry with FILE_NOT_FOUND, and a path outside the containment roots with PERMISSION_DENIED.
   * OPTIONAL: an adapter that cannot set times omits it (OPFS). A caller that finds it absent
   * treats the times as not set — git's freshen then writes a fresh copy instead.
   */
  readonly utimeNow?: (path: string) => Promise<void>;

  /**
   * Recursively remove a file or directory tree.
   *
   * Idempotent: a missing path returns void (no error).
   *
   * Symlink-safe: does NOT follow symlinks during traversal. When a directory entry is a
   * symlink, the symlink itself is removed (the link, not its target), and the walk does
   * not descend into it. This prevents an attacker who plants a symlink under a doomed
   * directory from having `rmRecursive` reach outside the containment root.
   */
  readonly rmRecursive: (path: string) => Promise<void>;

  /**
   * Open a file with the platform equivalent of `O_NOFOLLOW` — refuses to open the path
   * if its leaf is a symbolic link. Used by callers that must read/write a regular file
   * without crossing a symlink hop (e.g., lockfile creation under the git dir).
   *
   * - Node: `fs.open(path, O_NOFOLLOW | (mode === 'write' ? O_WRONLY : O_RDONLY))`.
   * - Memory: rejects with `PERMISSION_DENIED` when the leaf is a memory symlink entry.
   * - Browser OPFS: throws `UNSUPPORTED_OPERATION` (OPFS has no symlinks; callers can
   *  fall back to a plain `read`/`write` because the no-follow guarantee holds vacuously).
   *
   * Throws `FILE_NOT_FOUND` if the leaf does not exist (in `read` mode).
   * Throws `PERMISSION_DENIED` if the leaf is a symlink.
   */
  readonly openWithNoFollow: (path: string, mode: 'read' | 'write') => Promise<FileHandle>;

  /**
   * Absolute path to the current user's home directory.
   *
   * - Node: `os.homedir()`.
   * - Memory: a fixed value injected via constructor options (default `'/home/user'`).
   * - Browser: throws `UNSUPPORTED_OPERATION` (no concept of a home directory).
   */
  readonly homedir: () => string;

  /**
   * Absolute path to the user's XDG config home — `$XDG_CONFIG_HOME` when set
   * and non-empty, otherwise `<homedir>/.config`.
   *
   * - Node: reads `process.env.XDG_CONFIG_HOME`, falls back to `<homedir>/.config`.
   * - Memory: fixed value injected via constructor options.
   * - Browser: throws `UNSUPPORTED_OPERATION`.
   */
  readonly xdgConfigHome: () => string;

  /**
   * Absolute path to the platform's system git config file.
   *
   * - Node POSIX: `/etc/gitconfig`.
   * - Node Windows: `<ProgramData>\Git\config` (ProgramData from env, default `C:\ProgramData`).
   * - Memory: fixed value injected via constructor options.
   * - Browser: throws `UNSUPPORTED_OPERATION`.
   */
  readonly systemConfigPath: () => string;
}
