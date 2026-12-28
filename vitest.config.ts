import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./tooling/vitest-temp-root.setup.ts'],
    // Boundary tests exercise genuinely large limits (1M tree entries,
    // multi-megabyte caps, million-iteration diff budgets). They finish in a
    // few seconds normally, but Stryker's per-statement coverage
    // instrumentation amplifies tight-loop cost far past the 5s default — so
    // the suite uses a generous ceiling rather than spuriously timing out.
    testTimeout: 120_000,
    // Restore every spy after each test, rather than trusting each test to do
    // it in its own Assert block. A `mockRestore()` written as the last
    // statement of a test never runs when an earlier assertion in that test
    // fails, so one real failure leaks its spy into every later test in the
    // file and reports as several — which turns a one-line diagnosis into a
    // hunt through cascading noise.
    restoreMocks: true,
    // Pin the timezone so calendar-component date arithmetic (approxidate's
    // ISO-form parsing) is deterministic across hosts and CI runners.
    //
    // HOME/USERPROFILE/XDG_CONFIG_HOME point at a path that cannot exist, so
    // no test can reach the machine's real user config. The scope-aware
    // porcelain reader (`git config --global …`) resolves those paths, and a
    // node-backed test would otherwise resolve them to this developer's own
    // `~/.gitconfig` — which has already broken a byte comparison here. A
    // missing file reads as empty config (already the contract for the local
    // file), so a non-existent directory is sufficient; no fixture is created.
    env: {
      TZ: 'UTC',
      HOME: '/nonexistent/tsgit-vitest-isolated-home',
      USERPROFILE: '/nonexistent/tsgit-vitest-isolated-home',
      XDG_CONFIG_HOME: '/nonexistent/tsgit-vitest-isolated-home/.config',
    },
    // Use every logical core (default is n-1 on runs and n/2 in watch mode);
    // the percentage form scales to each machine, so CI stays safe.
    maxWorkers: '100%',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts', 'tooling/test/unit/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          // Interop setup hooks spawn real git hundreds of times to build
          // fixtures; on a loaded machine that outlasts the 10s default, and
          // a timed-out `beforeAll` fails every row of the suite at once.
          hookTimeout: 60_000,
          include: ['test/integration/**/*.test.ts', 'tooling/test/integration/**/*.test.ts'],
          exclude: [
            // Folder-segregated platform-specific integration suites run in
            // their own CI jobs (posix-integration + win-integration).
            'test/integration/posix-only/**',
            'test/integration/win-only/**',
            // Also exclude node_modules (default) — restated when overriding
            // the default `exclude` array.
            '**/node_modules/**',
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'posix-integration',
          include: ['test/integration/posix-only/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'win-integration',
          include: ['test/integration/win-only/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          // Cross-adapter parity drivers. Runs the same scenarios against
          // Node and Memory adapters and asserts byte-identical results.
          // The Browser driver lives in test/browser/parity.spec.ts and
          // runs through Playwright.
          name: 'parity',
          include: ['test/parity/**/*.test.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: [
        'src/domain/**/*.ts',
        'src/ports/**/*.ts',
        'src/adapters/*.ts',
        'src/adapters/node/**/*.ts',
        'src/adapters/memory/**/*.ts',
        'src/operators/**/*.ts',
      ],
      exclude: ['src/**/index.ts', 'src/**/*.d.ts'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
      reporter: ['text', 'html', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
    },
  },
});
