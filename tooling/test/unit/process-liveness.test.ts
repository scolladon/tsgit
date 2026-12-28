import { describe, expect, it, vi } from 'vitest';

import { isProcessAlive } from '../../process-liveness.ts';

// Above Linux's default pid_max (4 194 304) and far above macOS's, so no live
// process can own it.
const DEAD_PID = 4_194_305;

describe('isProcessAlive', () => {
  describe('Given the current process id and a pid no process can own', () => {
    describe('When isProcessAlive asks the kernel', () => {
      it('Then it answers true for this process and false for the impossible pid', () => {
        // Arrange
        const sut = isProcessAlive;

        // Act
        const self = sut(process.pid);
        const nobody = sut(DEAD_PID);

        // Assert
        expect(self).toBe(true);
        expect(nobody).toBe(false);
      });
    });
  });

  describe('Given a kernel that refuses the signal with EPERM', () => {
    describe('When isProcessAlive asks it', () => {
      it('Then the refusal counts as alive on every platform', () => {
        // Arrange
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        });
        const sut = isProcessAlive;

        // Act
        let result: boolean;
        try {
          result = sut(1234);
        } finally {
          killSpy.mockRestore();
        }

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given pid 1, a live process this user may not signal', () => {
    describe('When isProcessAlive asks the kernel', () => {
      // Signal-0 permission semantics are POSIX; under root the call simply
      // succeeds, so the row can only pass, never falsely fail.
      it.skipIf(process.platform === 'win32')('Then a refused signal still counts as alive', () => {
        // Arrange
        const sut = isProcessAlive;

        // Act
        const result = sut(1);

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});
