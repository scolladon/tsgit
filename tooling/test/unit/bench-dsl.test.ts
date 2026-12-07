import { describe, expect, it, vi } from 'vitest';

import {
  fixedRunOptions,
  hooksFor,
  onMeasuredRun,
  prepared,
} from '../../../test/bench/support/bench-dsl.ts';

const noop = (): void => undefined;
// The hook never reads its task argument, so no tinybench task is built for it.
const noTask = undefined;

describe('onMeasuredRun', () => {
  describe('Given a scenario teardown', () => {
    describe('When the hook fires after warmup', () => {
      it('Then the teardown is not called', () => {
        // Arrange
        const teardown = vi.fn();
        const sut = onMeasuredRun;

        // Act
        sut(teardown)('warmup');

        // Assert
        expect(teardown).not.toHaveBeenCalled();
      });
    });

    describe('When the hook fires after the measured run', () => {
      it('Then the teardown is called exactly once', () => {
        // Arrange
        const teardown = vi.fn();
        const sut = onMeasuredRun;

        // Act
        sut(teardown)('run');

        // Assert
        expect(teardown).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('hooksFor', () => {
  describe('Given a comparison without a teardown', () => {
    describe('When hooksFor routes it', () => {
      it('Then both benches receive throwing options and neither carries a teardown', () => {
        // Arrange
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop });

        // Assert
        expect(result.tsgit?.throws).toBe(true);
        expect(result.baseline?.throws).toBe(true);
        expect(result.tsgit?.teardown).toBeUndefined();
        expect(result.baseline?.teardown).toBeUndefined();
      });
    });
  });

  describe('Given a comparison with a baseline and no teardown', () => {
    describe('When hooksFor routes it', () => {
      it('Then both benches receive throwing options and neither carries a teardown', () => {
        // Arrange
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop });

        // Assert
        expect(result.tsgit?.throws).toBe(true);
        expect(result.baseline?.throws).toBe(true);
        expect(result.tsgit?.teardown).toBeUndefined();
        expect(result.baseline?.teardown).toBeUndefined();
      });
    });
  });

  describe('Given a tsgit-only comparison with a teardown', () => {
    describe('When hooksFor routes it', () => {
      it('Then the tsgit bench carries a hook that fires the teardown after the run only', async () => {
        // Arrange
        const teardown = vi.fn();
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, teardown });
        await result.tsgit?.teardown?.(noTask, 'warmup');
        const callsAfterWarmup = teardown.mock.calls.length;
        await result.tsgit?.teardown?.(noTask, 'run');

        // Assert
        expect(callsAfterWarmup).toBe(0);
        expect(teardown).toHaveBeenCalledTimes(1);
        expect(result.tsgit?.throws).toBe(true);
        expect(result.baseline?.throws).toBe(true);
        expect(result.baseline?.teardown).toBeUndefined();
      });
    });
  });

  describe('Given a comparison with a baseline and a teardown', () => {
    describe('When hooksFor routes it', () => {
      it('Then only the baseline, the last bench to run, carries a hook that fires after its run', async () => {
        // Arrange
        const teardown = vi.fn();
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop, teardown });
        await result.baseline?.teardown?.(noTask, 'run');

        // Assert
        expect(teardown).toHaveBeenCalledTimes(1);
        expect(result.tsgit?.throws).toBe(true);
        expect(result.baseline?.throws).toBe(true);
        expect(result.tsgit?.teardown).toBeUndefined();
      });
    });
  });
});

describe('hooksFor with a setup', () => {
  describe('Given a tsgit-only comparison with a setup', () => {
    describe('When its hooks fire for the warmup then the run', () => {
      it('Then the setup is called once, at the warmup', async () => {
        // Arrange
        const setup = vi.fn();
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, setup });
        await result.tsgit?.setup?.(noTask, 'warmup');
        const callsAfterWarmup = setup.mock.calls.length;
        await result.tsgit?.setup?.(noTask, 'run');

        // Assert
        expect(callsAfterWarmup).toBe(1);
        expect(setup).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Given a baseline, a setup and a teardown', () => {
    describe('When only the tsgit bench runs', () => {
      it('Then the setup and the teardown each fire once', async () => {
        // Arrange
        const setup = vi.fn();
        const teardown = vi.fn();
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop, setup, teardown });
        await result.tsgit?.setup?.(noTask, 'warmup');
        await result.tsgit?.setup?.(noTask, 'run');
        await result.tsgit?.teardown?.(noTask, 'warmup');
        await result.tsgit?.teardown?.(noTask, 'run');

        // Assert
        expect(setup).toHaveBeenCalledTimes(1);
        expect(teardown).toHaveBeenCalledTimes(1);
      });
    });

    describe('When only the baseline runs', () => {
      it('Then the setup and the teardown each fire once', async () => {
        // Arrange
        const setup = vi.fn();
        const teardown = vi.fn();
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop, setup, teardown });
        await result.baseline?.setup?.(noTask, 'warmup');
        await result.baseline?.setup?.(noTask, 'run');
        await result.baseline?.teardown?.(noTask, 'warmup');
        await result.baseline?.teardown?.(noTask, 'run');

        // Assert
        expect(setup).toHaveBeenCalledTimes(1);
        expect(teardown).toHaveBeenCalledTimes(1);
      });
    });

    describe('When both run in order', () => {
      it('Then the calls are setup, teardown, setup, teardown', async () => {
        // Arrange
        const calls: string[] = [];
        const setup = (): void => {
          calls.push('setup');
        };
        const teardown = (): void => {
          calls.push('teardown');
        };
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop, setup, teardown });
        for (const bench of [result.tsgit, result.baseline]) {
          await bench?.setup?.(noTask, 'warmup');
          await bench?.setup?.(noTask, 'run');
          await bench?.teardown?.(noTask, 'warmup');
          await bench?.teardown?.(noTask, 'run');
        }

        // Assert
        expect(calls).toEqual(['setup', 'teardown', 'setup', 'teardown']);
      });
    });
  });

  describe('Given a baseline and a teardown but no setup', () => {
    describe('When hooksFor routes it', () => {
      it('Then only the baseline carries the teardown and neither carries a setup', () => {
        // Arrange
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop, teardown: noop });

        // Assert
        expect(result.tsgit?.teardown).toBeUndefined();
        expect(result.baseline?.teardown).toBeDefined();
        expect(result.tsgit).not.toHaveProperty('setup');
        expect(result.baseline).not.toHaveProperty('setup');
      });
    });
  });

  describe('Given a setup that rejects', () => {
    describe('When the hook fires for the warmup', () => {
      it('Then it rejects with that same error', async () => {
        // Arrange
        const failure = new Error('fixture build failed');
        const setup = (): Promise<void> => Promise.reject(failure);
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, setup });
        let caught: unknown;
        try {
          await result.tsgit?.setup?.(noTask, 'warmup');
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(failure);
      });
    });
  });

  describe('Given no setup', () => {
    describe('When hooksFor routes it', () => {
      it('Then neither bench carries a setup option', () => {
        // Arrange
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop });

        // Assert
        expect(result.tsgit).not.toHaveProperty('setup');
        expect(result.baseline).not.toHaveProperty('setup');
      });
    });
  });
});

describe('prepared', () => {
  describe('Given a fixture not set up', () => {
    describe('When get is called', () => {
      it('Then it throws the read-before-setup message', () => {
        // Arrange
        const sut = prepared;
        const fixture = sut(async () => 'value');

        // Act
        const act = (): string => fixture.get();

        // Assert
        expect(act).toThrow('bench fixture read before its setup ran');
      });
    });

    describe('When its release hook fires', () => {
      it('Then the disposer is not called', async () => {
        // Arrange
        const dispose = vi.fn();
        const sut = prepared;
        const fixture = sut(async () => 'value');

        // Act
        await fixture.release(dispose)();

        // Assert
        expect(dispose).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a fixture set up', () => {
    describe('When get is called twice', () => {
      it('Then it returns the built value and build ran once', async () => {
        // Arrange
        const build = vi.fn(async () => ({ id: 1 }));
        const sut = prepared;
        const fixture = sut(build);
        await fixture.setup();

        // Act
        const first = fixture.get();
        const second = fixture.get();

        // Assert
        expect(first).toBe(second);
        expect(first).toEqual({ id: 1 });
        expect(build).toHaveBeenCalledTimes(1);
      });
    });

    describe('When its release hook fires', () => {
      it('Then the disposer receives the built value', async () => {
        // Arrange
        const dispose = vi.fn();
        const sut = prepared;
        const fixture = sut(async () => 'value');
        await fixture.setup();

        // Act
        await fixture.release(dispose)();

        // Assert
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledWith('value');
      });
    });

    describe('When its release hook fires twice', () => {
      it('Then the disposer runs once and get then throws', async () => {
        // Arrange
        const dispose = vi.fn();
        const sut = prepared;
        const fixture = sut(async () => 'value');
        await fixture.setup();
        const release = fixture.release(dispose);

        // Act
        await release();
        await release();

        // Assert
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(() => fixture.get()).toThrow('bench fixture read before its setup ran');
      });
    });

    describe('When setup runs again', () => {
      it('Then the fixture is rebuilt and get returns the new value', async () => {
        // Arrange
        let counter = 0;
        const sut = prepared;
        const fixture = sut(async () => {
          counter += 1;
          return counter;
        });
        await fixture.setup();

        // Act
        await fixture.setup();

        // Assert
        expect(fixture.get()).toBe(2);
      });
    });
  });
});

describe('fixedRunOptions', () => {
  describe('Given a fixed iteration budget', () => {
    describe('When the run options are built', () => {
      it('Then time is zeroed so exactly warmup plus measured calls run', () => {
        // Arrange
        const sut = fixedRunOptions;

        // Act
        const result = sut({ warmup: 2, measured: 10 });

        // Assert
        expect(result).toEqual({ time: 0, warmupTime: 0, iterations: 10, warmupIterations: 2 });
      });
    });
  });
});

describe('hooksFor with fixed iterations', () => {
  describe('Given a tsgit-only comparison with a setup, a teardown and a fixed budget', () => {
    describe('When hooksFor routes it', () => {
      it('Then the tsgit bench carries the budget and both hooks, and the unused slot carries none', () => {
        // Arrange
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, setup: noop, teardown: noop }, { warmup: 1, measured: 3 });

        // Assert
        const budget = { time: 0, warmupTime: 0, iterations: 3, warmupIterations: 1 };
        expect(result.tsgit).toMatchObject({ ...budget, throws: true });
        expect(result.tsgit).toHaveProperty('setup');
        expect(result.tsgit).toHaveProperty('teardown');
        expect(result.baseline).not.toHaveProperty('setup');
        expect(result.baseline).not.toHaveProperty('teardown');
      });
    });
  });

  describe('Given a baseline, a setup, a teardown and a fixed budget', () => {
    describe('When hooksFor routes it', () => {
      it('Then both benches carry the budget and throws', () => {
        // Arrange
        const sut = hooksFor;

        // Act
        const result = sut(
          { sut: noop, baseline: noop, setup: noop, teardown: noop },
          { warmup: 1, measured: 3 },
        );

        // Assert
        const budget = { time: 0, warmupTime: 0, iterations: 3, warmupIterations: 1 };
        expect(result.tsgit).toMatchObject({ ...budget, throws: true });
        expect(result.baseline).toMatchObject({ ...budget, throws: true });
      });
    });
  });

  describe('Given a baseline, a teardown and a fixed budget', () => {
    describe('When hooksFor routes it', () => {
      it('Then both benches carry the budget and throws, and the teardown rides on the baseline', async () => {
        // Arrange
        const teardown = vi.fn();
        const sut = hooksFor;

        // Act
        const result = sut({ sut: noop, baseline: noop, teardown }, { warmup: 1, measured: 3 });
        await result.baseline?.teardown?.(noTask, 'run');

        // Assert
        const budget = { time: 0, warmupTime: 0, iterations: 3, warmupIterations: 1 };
        expect(result.tsgit).toMatchObject({ ...budget, throws: true });
        expect(result.baseline).toMatchObject({ ...budget, throws: true });
        expect(result.tsgit?.teardown).toBeUndefined();
        expect(teardown).toHaveBeenCalledTimes(1);
      });
    });
  });
});
