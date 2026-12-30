/**
 * `submodule` porcelain — the `repo.submodule.*` nested namespace.
 *
 * `list` materialises the streaming `walkSubmodules` primitive over a tree-ish
 * (mirrors `log` / `walkCommits`). The write verbs (`init` / `sync` / `deinit`)
 * operate on local state — the working-tree `.gitmodules`, `.git/config`
 * `[submodule "<name>"]` sections, and (for `deinit`) the submodule working
 * tree. Each verb is a Context-aware function returning a per-verb concrete
 * result (no discriminator), in its own module under `internal/`; the namespace
 * binder lives in `internal/submodule-namespace.ts`.
 */
export type { SubmoduleEntry } from '../primitives/types.js';
export {
  type SubmoduleAddEntry,
  type SubmoduleAddOptions,
  type SubmoduleAddResult,
  submoduleAdd,
} from './internal/submodule-add.js';
export {
  type SubmoduleDeinitEntry,
  type SubmoduleDeinitOptions,
  type SubmoduleDeinitResult,
  submoduleDeinit,
} from './internal/submodule-deinit.js';
export {
  type SubmoduleInitEntry,
  type SubmoduleInitOptions,
  type SubmoduleInitResult,
  submoduleInit,
} from './internal/submodule-init.js';
export {
  type SubmoduleListOptions,
  type SubmoduleListResult,
  submoduleList,
} from './internal/submodule-list.js';
export {
  type SubmoduleSyncEntry,
  type SubmoduleSyncOptions,
  type SubmoduleSyncResult,
  submoduleSync,
} from './internal/submodule-sync.js';
export {
  type SubmoduleUpdateEntry,
  type SubmoduleUpdateOptions,
  type SubmoduleUpdateResult,
  submoduleUpdate,
} from './internal/submodule-update.js';
