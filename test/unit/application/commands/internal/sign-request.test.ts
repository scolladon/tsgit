import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  resolveSignRequest,
  signCommitData,
  signOrThrow,
} from '../../../../../src/application/commands/internal/sign-request.js';
import type { ParsedConfig } from '../../../../../src/application/primitives/config-read.js';
import { createCommit } from '../../../../../src/application/primitives/create-commit.js';
import { readObject } from '../../../../../src/application/primitives/read-object.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import {
  type AuthorIdentity,
  type Commit,
  type ObjectId,
  serializeCommitContent,
} from '../../../../../src/domain/objects/index.js';
import { gpgSignerStub, stubCommandRunner } from '../../primitives/helpers/stub-command-runner.js';

const identity: AuthorIdentity = {
  name: 'A U Thor',
  email: 'author@example.com',
  timestamp: 1234567890,
  timezoneOffset: '+0000',
};

const identLine = 'A U Thor <author@example.com>';

describe('resolveSignRequest', () => {
  describe('Given a config with no gpg.format', () => {
    describe('When the sign request resolves', () => {
      it('Then the format defaults to openpgp', () => {
        // Arrange
        const config: ParsedConfig = {};

        const sut = resolveSignRequest;

        // Act
        const result = sut(config, identity, undefined);

        // Assert
        expect(result.format).toBe('openpgp');
      });
    });
  });

  describe('Given format ssh with neither an override key nor user.signingKey', () => {
    describe('When the sign request resolves', () => {
      it('Then the format is ssh and the selector is the empty string', () => {
        // Arrange
        const config: ParsedConfig = { gpg: { format: 'ssh' } };

        const sut = resolveSignRequest;

        // Act
        const result = sut(config, identity, undefined);

        // Assert
        expect(result.format).toBe('ssh');
        expect(result.selector).toBe('');
      });
    });
  });

  describe('Given a gpg.format and a combination of override key / user.signingKey', () => {
    describe('When the sign request resolves', () => {
      it.each([
        {
          config: { gpg: { format: 'ssh' } } as ParsedConfig,
          override: '/keys/id_ed25519.pub',
          expectedSelector: '/keys/id_ed25519.pub',
          label: 'format ssh with an override signKey uses it, not the identity',
        },
        {
          config: {
            gpg: { format: 'ssh' },
            user: { signingKey: '/keys/config.pub' },
          } as ParsedConfig,
          override: undefined,
          expectedSelector: '/keys/config.pub',
          label:
            'format ssh with user.signingKey and no override uses it with no identity fallback',
        },
        {
          config: { gpg: { format: 'openpgp' } } as ParsedConfig,
          override: undefined,
          expectedSelector: identLine,
          label:
            'format openpgp with neither an override key nor user.signingKey falls back to the "name <email>" identity string',
        },
        {
          config: {
            gpg: { format: 'openpgp' },
            user: { signingKey: 'DEADBEEF' },
          } as ParsedConfig,
          override: undefined,
          expectedSelector: 'DEADBEEF',
          label:
            'format openpgp with user.signingKey and no override takes precedence over the identity fallback',
        },
        {
          config: {
            gpg: { format: 'openpgp' },
            user: { signingKey: 'DEADBEEF' },
          } as ParsedConfig,
          override: 'OVERRIDE1',
          expectedSelector: 'OVERRIDE1',
          label:
            'format openpgp with both an override signKey and user.signingKey has the override win over both',
        },
      ])('Then $label', ({ config, override, expectedSelector }) => {
        // Arrange
        const sut = resolveSignRequest;

        // Act
        const result = sut(config, identity, override);

        // Assert
        expect(result.selector).toBe(expectedSelector);
      });
    });
  });

  describe('Given format openpgp with gpg.program configured', () => {
    describe('When the sign request resolves', () => {
      it('Then the request carries gpg.program', () => {
        // Arrange
        const config: ParsedConfig = { gpg: { format: 'openpgp', program: '/usr/bin/gpg2' } };

        const sut = resolveSignRequest;

        // Act
        const result = sut(config, identity, undefined);

        // Assert
        expect(result.program).toBe('/usr/bin/gpg2');
      });
    });
  });

  describe('Given format ssh with gpg.ssh.program configured', () => {
    describe('When the sign request resolves', () => {
      it('Then the request carries gpg.ssh.program', () => {
        // Arrange
        const config: ParsedConfig = {
          gpg: { format: 'ssh', program: '/usr/bin/gpg2', ssh: { program: '/usr/bin/ssh-keygen' } },
        };

        const sut = resolveSignRequest;

        // Act
        const result = sut(config, identity, undefined);

        // Assert
        expect(result.program).toBe('/usr/bin/ssh-keygen');
      });
    });
  });

  describe('Given a config with no program configured for the chosen format', () => {
    describe('When the sign request resolves', () => {
      it('Then program is omitted from the request entirely', () => {
        // Arrange
        const config: ParsedConfig = { gpg: { format: 'openpgp' } };

        const sut = resolveSignRequest;

        // Act
        const result = sut(config, identity, undefined);

        // Assert
        expect('program' in result).toBe(false);
      });
    });
  });
});

describe('signOrThrow', () => {
  describe('Given a signer that fails with a diagnostic on stderr', () => {
    describe('When the payload is signed', () => {
      it('Then it throws SIGNING_FAILED carrying the format and the diagnostic', async () => {
        // Arrange
        const runner = stubCommandRunner({
          exitCode: 2,
          stderr: new TextEncoder().encode('gpg: no key\n'),
        });
        const ctx = createMemoryContext({ command: runner });
        const sut = signOrThrow;

        // Act
        const result = await sut(ctx, new Uint8Array([1]), {
          format: 'openpgp',
          selector: 'K',
        }).catch((error: unknown) => error);

        // Assert
        expect(result).toBeInstanceOf(TsgitError);
        expect((result as TsgitError).data).toEqual({
          code: 'SIGNING_FAILED',
          reason: 'signer-failed',
          format: 'openpgp',
          output: 'gpg: no key\n',
        });
      });
    });
  });
});

describe('signCommitData', () => {
  describe('Given commit data whose message holds an escape', () => {
    describe('When it is signed', () => {
      it('Then the signer is handed the bytes the unsigned commit is stored as, without a warning', async () => {
        // Arrange
        const runner = gpgSignerStub(
          '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n',
        );
        const warn = vi.fn();
        const ctx = { ...createMemoryContext({ command: runner }), logger: { warn } };
        const data: Commit['data'] = {
          tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904' as ObjectId,
          parents: [],
          author: { ...identity, name: 'n\uDCE9' },
          committer: identity,
          message: 'm\uDCE9\n',
          extraHeaders: [],
        };
        const stored = await readObject(ctx, await createCommit(ctx, data));
        warn.mockClear();
        const sut = signCommitData;

        // Act
        await sut(ctx, {}, data, undefined);

        // Assert
        const result = runner.calls[0]?.stdin;
        expect(result).toEqual(serializeCommitContent(stored as Commit));
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
});
