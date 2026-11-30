/** The Node built-ins the cache needs; passed in so browser builds never load them. */
export interface NodeBuiltins {
  fs: typeof import('node:fs');
  path: typeof import('node:path');
  os: typeof import('node:os');
  crypto: typeof import('node:crypto');
}

/**
 * File system helpers for the OAuth token disk cache (#732). They keep cached
 * bearer tokens away from other local users:
 *
 * - the cache directory must be a directory owned by the current user, with
 *   no group or other access (a symlink is resolved and its target checked);
 * - files are written to an exclusive, randomly named temp file and renamed
 *   into place, so a symlink planted at the target name is replaced, never followed;
 * - files are opened with O_NOFOLLOW and checked with fstat before use.
 *
 * The uid and mode checks are POSIX-only. On Windows, Node ignores mode bits
 * and O_NOFOLLOW is not available; there the directory's ACL protects it.
 *
 * Mirrors camunda/camunda-8-js-sdk#926 (`SecureFileCache.ts`).
 */

const GROUP_OTHER = 0o077;
const GROUP_OTHER_WRITE = 0o022;

const isPosix = () => typeof process !== 'undefined' && process.platform !== 'win32';

const currentUid = () =>
  isPosix() && typeof process.getuid === 'function' ? process.getuid() : undefined;

export type CacheDirCheck = { safe: true; dir: string } | { safe: false; reason: string };

const STICKY = 0o1000;

/**
 * Check every ancestor of the resolved cache dir, from the root down. Another
 * user who can write to a non-sticky ancestor could rename the checked cache
 * dir away and put their own directory or a symlink in its place. Each
 * ancestor must be owned by root or the current user, and must not be
 * group/other writable unless it is sticky (like /tmp).
 */
function checkAncestors(node: NodeBuiltins, resolved: string, uid: number | undefined) {
  const { fs, path } = node;
  let current = path.dirname(resolved);
  const chain: string[] = [];
  while (true) {
    chain.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const ancestor of chain) {
    const st = fs.lstatSync(ancestor);
    if (uid !== undefined && st.uid !== 0 && st.uid !== uid) {
      return `its parent directory ${ancestor} is owned by uid ${st.uid}, not root or the current user (uid ${uid})`;
    }
    if (st.mode & 0o022 && !(st.mode & STICKY)) {
      return `its parent directory ${ancestor} is writable by group/other and not sticky`;
    }
  }
  return undefined;
}

/**
 * Create the cache directory (mode 0700) if it is missing, then check that only
 * the current user can reach it. Returns the resolved directory to use.
 */
export function prepareCacheDir(node: NodeBuiltins, dir: string): CacheDirCheck {
  const { fs } = node;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Resolve a symlinked cache dir and check its target. Using the resolved path
  // from here on means swapping the link later has no effect.
  const resolved = fs.realpathSync(dir);
  const stat = fs.lstatSync(resolved);
  if (!stat.isDirectory()) return { safe: false, reason: 'it is not a directory' };
  if (!isPosix()) return { safe: true, dir: resolved };
  const uid = currentUid();
  const ancestorProblem = checkAncestors(node, resolved, uid);
  if (ancestorProblem) return { safe: false, reason: ancestorProblem };
  if (uid !== undefined && stat.uid !== uid) {
    return {
      safe: false,
      reason: `it is owned by uid ${stat.uid}, not the current user (uid ${uid})`,
    };
  }
  if (stat.mode & GROUP_OTHER_WRITE) {
    // Another user may already have planted or swapped entries; refuse it.
    return {
      safe: false,
      reason: `its mode ${(stat.mode & 0o777).toString(8)} lets group/other write to it`,
    };
  }
  if (stat.mode & GROUP_OTHER) {
    // Strip group/other bits only; never widen the user's own bits.
    try {
      fs.chmodSync(resolved, stat.mode & 0o777 & ~GROUP_OTHER);
    } catch {
      /* checked below */
    }
    const after = fs.lstatSync(resolved).mode;
    if (after & GROUP_OTHER) {
      return {
        safe: false,
        reason: `its mode ${(after & 0o777).toString(8)} gives group/other access and could not be tightened`,
      };
    }
  }
  return { safe: true, dir: resolved };
}

/**
 * Write `data` to `dir/name` with mode 0600 without following a symlink or
 * reusing a file another user prepared: write to an exclusive temp file, then
 * rename it over the target. rename replaces a link instead of following it.
 */
export function writeSecureFile(node: NodeBuiltins, dir: string, name: string, data: string) {
  const { fs, path, crypto } = node;
  const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
  const target = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
    0o600
  );
  try {
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export type SecureRead =
  | { ok: true; data: string }
  | { ok: false; missing?: boolean; reason: string };

/**
 * Read a cache file only if it is a regular file owned by the current user.
 * A symlink is refused (O_NOFOLLOW). An own file with group/other bits is
 * tightened and then read; one writable by group/other is refused.
 */
export function readSecureFile(node: NodeBuiltins, file: string): SecureRead {
  const { fs } = node;
  const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
  // O_NONBLOCK: opening a planted FIFO must not block the event loop; the
  // fstat check below then rejects it as not a regular file.
  const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, missing: true, reason: 'it does not exist' };
    return {
      ok: false,
      reason:
        code === 'ELOOP' || code === 'EMLINK'
          ? 'it is a symbolic link'
          : `it could not be opened (${code})`,
    };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'it is not a regular file' };
    if (isPosix()) {
      const uid = currentUid();
      if (uid !== undefined && stat.uid !== uid) {
        return {
          ok: false,
          reason: `it is owned by uid ${stat.uid}, not the current user (uid ${uid})`,
        };
      }
      if (stat.mode & GROUP_OTHER_WRITE) {
        // Another user could have written this content; never trust it.
        return { ok: false, reason: 'it is writable by group/other' };
      }
      if (stat.mode & GROUP_OTHER) {
        fs.fchmodSync(fd, stat.mode & 0o777 & ~GROUP_OTHER);
      }
    }
    return { ok: true, data: fs.readFileSync(fd, 'utf8') };
  } finally {
    fs.closeSync(fd);
  }
}
