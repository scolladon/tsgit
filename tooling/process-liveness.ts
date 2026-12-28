/** Answers whether a pid still belongs to a running process. */
export type ProcessLiveness = (pid: number) => boolean;

export const errorCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;

/**
 * Signal 0 delivers nothing; it only asks whether the pid exists. Only "no such
 * process" means dead: a pid that exists but is not ours (EPERM, EACCES) and any
 * argument the kernel or Node refuses both keep the safe answer.
 */
export const isProcessAlive: ProcessLiveness = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) !== 'ESRCH';
  }
};
