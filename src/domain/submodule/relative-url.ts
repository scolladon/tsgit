import { relativeUrlUnresolvable } from './error.js';

/**
 * Resolve a relative submodule URL (`./sub`, `../sub`, `../../x`) against a base
 * remote URL — a verbatim port of git's `remote.c:relative_url` +
 * `chop_last_dir` + `connect.c:url_is_local_not_ssh` (git 2.54.0), POSIX
 * semantics (the Windows DOS-drive branch of `url_is_local_not_ssh` /
 * `is_absolute_path` is inert on the platform our faithfulness harness runs and
 * is therefore omitted).
 *
 * A URL that is not "local, not ssh" (`https://…`, `git@host:…`) or is an
 * absolute path (`/abs`) is returned verbatim. Otherwise `../` pops one
 * component off the base and `./` keeps it; for scp bases the colon is restored
 * once the path is exhausted (`chop_last_dir`'s colon return).
 */
const DOT_SLASH = './';
const DOT_DOT_SLASH = '../';

const isAbsolutePath = (value: string): boolean => value.startsWith('/');

const urlIsLocalNotSsh = (url: string): boolean => {
  const colon = url.indexOf(':');
  const slash = url.indexOf('/');
  // Stryker disable next-line EqualityOperator: equivalent — slash>=0→slash>0 differs only at slash===0 (a '/'-prefixed absolute path, where both callers short-circuit on isAbsolutePath before this value is read); slash<colon→slash<=colon can't differ since '/' and ':' never share an index, so slash===colon only when both -1, already returned by colon<0.
  return colon < 0 || (slash >= 0 && slash < colon);
};

interface Chopped {
  readonly base: string;
  readonly colonSep: boolean;
}

/** Pop one trailing component off `base`; returns whether a colon was consumed. */
const chopLastDir = (base: string, isRelative: boolean): Chopped => {
  const slash = base.lastIndexOf('/');
  if (slash >= 0) return { base: base.slice(0, slash), colonSep: false };
  const colon = base.lastIndexOf(':');
  if (colon >= 0) return { base: base.slice(0, colon), colonSep: true };
  if (isRelative || base === '.') throw relativeUrlUnresolvable(base);
  return { base: '.', colonSep: false };
};

const normaliseRelativeBase = (base: string): string =>
  base.startsWith(DOT_SLASH) || base.startsWith(DOT_DOT_SLASH) ? base : `${DOT_SLASH}${base}`;

/** `url` with each leading `../` spent on a component of `onto`. */
const resolveOnto = (onto: string, url: string, isRelative: boolean): string => {
  let base = onto;
  let rest = url;
  let colonSep = false;
  // Stryker disable next-line EqualityOperator: equivalent — rest.length is never negative; when rest is '' the body breaks immediately (no './' or '../' prefix), so >0 and >=0 exit in the same state.
  while (rest.length > 0) {
    if (rest.startsWith(DOT_DOT_SLASH)) {
      rest = rest.slice(DOT_DOT_SLASH.length);
      const chopped = chopLastDir(base, isRelative);
      base = chopped.base;
      colonSep = colonSep || chopped.colonSep;
    } else if (rest.startsWith(DOT_SLASH)) {
      rest = rest.slice(DOT_SLASH.length);
    } else {
      break;
    }
  }
  const joined = `${base}${colonSep ? ':' : '/'}${rest}`;
  const trimmed = rest.endsWith('/') ? joined.slice(0, -1) : joined;
  return trimmed.startsWith(DOT_SLASH) ? trimmed.slice(DOT_SLASH.length) : trimmed;
};

/** `upPath` leads from the reader of the result to where a relative base holds: only such a result needs it. */
export const relativeUrl = (remoteUrl: string, url: string, upPath = ''): string => {
  if (!urlIsLocalNotSsh(url) || isAbsolutePath(url)) return url;
  const base = remoteUrl.endsWith('/') ? remoteUrl.slice(0, -1) : remoteUrl;
  if (!urlIsLocalNotSsh(base) || isAbsolutePath(base)) return resolveOnto(base, url, false);
  return `${upPath}${resolveOnto(normaliseRelativeBase(base), url, true)}`;
};

/** git's `get_up_path`: from a submodule's path up to the work tree that records it. */
export const upPathOf = (path: string): string => DOT_DOT_SLASH.repeat(path.split('/').length);

/**
 * Resolve a `.gitmodules` submodule URL against the superproject's base URL.
 * git only treats a URL as relative when it starts with `./` or `../` (the
 * `starts_with_dot_slash` / `starts_with_dot_dot_slash` gate around
 * `relative_url`); every other form — bare `sub`, `https://…`, `git@h:…`,
 * `/abs` — is used verbatim.
 */
export const resolveSubmoduleUrl = (base: string, url: string, upPath = ''): string =>
  isRelativeSubmoduleUrl(url) ? relativeUrl(base, url, upPath) : url;

/** git's `starts_with_dot_slash || starts_with_dot_dot_slash`: the urls that need a base. */
export const isRelativeSubmoduleUrl = (url: string): boolean =>
  url.startsWith(DOT_SLASH) || url.startsWith(DOT_DOT_SLASH);
