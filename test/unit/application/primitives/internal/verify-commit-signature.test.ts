import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { verifyCommitSignature } from '../../../../../src/application/primitives/internal/verify-commit-signature.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import { encodeEscaped } from '../../../../../src/domain/objects/encoding.js';
import type {
  CommandRequest,
  CommandResult,
  CommandRunner,
} from '../../../../../src/ports/command-runner.js';
import type { Context } from '../../../../../src/ports/context.js';

/** UTF-8, with a lone U+DC80..U+DCFF written as its byte: how a test scripts raw verifier output. */
const enc = encodeEscaped;

const PGP_SIG = '-----BEGIN PGP SIGNATURE-----\n\nabc\n-----END PGP SIGNATURE-----\n';
const SSH_SIG = '-----BEGIN SSH SIGNATURE-----\nabc\n-----END SSH SIGNATURE-----\n';
const X509_SIG = '-----BEGIN SIGNED MESSAGE-----\nabc\n-----END SIGNED MESSAGE-----\n';
const PAYLOAD = enc('tree 0\n\nmsg\n');
const FPR = 'SHA256:58jgAsSNMbfeb/dT6phjcmxBcoEZOiA07RjWl53ba9o';

interface Scripted {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

interface Harness {
  readonly ctx: Context;
  readonly requests: CommandRequest[];
  /** The first staged buffer path a verifier was handed. */
  readonly bufferPath: string;
  readonly seenBuffer: string[];
  /** The bytes of each staged buffer, as the verifier found them. */
  readonly seenBytes: Uint8Array[];
}

const STAGED_BUFFER = /\/\.git_vtag_tmp[A-Za-z0-9]{6}$/;

/** The program and its arguments, space-joined — for matching a scripted step. */
const commandLine = (request: CommandRequest): string =>
  [request.command, ...(request.args ?? [])].join(' ');

const harness = (script: (request: CommandRequest) => Scripted | 'throw'): Harness => {
  const requests: CommandRequest[] = [];
  const seenBuffer: string[] = [];
  const seenBytes: Uint8Array[] = [];
  const stagedPaths: string[] = [];
  const holder: { ctx?: Context } = {};
  const runner: CommandRunner = {
    async run(request): Promise<CommandResult> {
      requests.push(request);
      const staged = request.args?.find((arg) => STAGED_BUFFER.test(arg)) ?? '';
      stagedPaths.push(staged);
      const buffer = await holder.ctx?.fs.read(staged);
      seenBytes.push(buffer ?? new Uint8Array(0));
      seenBuffer.push(new TextDecoder().decode(buffer));
      const scripted = script(request);
      if (scripted === 'throw') throw new Error('spawn failed');
      return {
        exitCode: scripted.exitCode ?? 0,
        stdout: enc(scripted.stdout ?? ''),
        stderr: enc(scripted.stderr ?? ''),
      };
    },
  };
  const ctx = createMemoryContext({ command: runner });
  holder.ctx = ctx;
  return {
    ctx,
    requests,
    get bufferPath() {
      return stagedPaths[0] ?? '';
    },
    seenBuffer,
    seenBytes,
  };
};

const status = (...lines: string[]): string => lines.map((l) => `[GNUPG:] ${l}\n`).join('');

const gpgContext = (stdout: string, stderr = ''): Context =>
  harness(() => ({ stdout, stderr })).ctx;

const GPG_INPUT = { payload: PAYLOAD, signature: PGP_SIG };

const abortCode = (error: unknown): string | undefined =>
  error instanceof TsgitError ? error.data.code : undefined;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('verifyCommitSignature', () => {
  describe.each([
    ['GOODSIG', 'G'],
    ['BADSIG', 'B'],
    ['EXPSIG', 'X'],
    ['EXPKEYSIG', 'Y'],
    ['REVKEYSIG', 'R'],
  ] as const)('Given a gpg status line %s', (keyword, letter) => {
    describe('When the signature is verified', () => {
      it(`Then the result is ${letter} with the key and signer`, async () => {
        // Arrange
        const ctx = gpgContext(status(`${keyword} 1122334455667788 Jane Doe <j@x.y>`));

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({
          result: letter,
          key: '1122334455667788',
          signer: 'Jane Doe <j@x.y>',
        });
      });
    });
  });

  describe('Given an ERRSIG status line', () => {
    describe('When the signature is verified', () => {
      it('Then the result is E with the key and no signer', async () => {
        // Arrange
        const ctx = gpgContext(status('ERRSIG AAAA 1 8 00 1700000000 9 FFFF'));

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ result: 'E', key: 'AAAA', signer: '' });
      });
    });
  });

  describe.each([
    ['TRUST_UNDEFINED', 'undefined'],
    ['TRUST_NEVER', 'never'],
    ['TRUST_MARGINAL', 'marginal'],
    ['TRUST_FULLY', 'fully'],
    ['TRUST_ULTIMATE', 'ultimate'],
  ] as const)('Given a gpg status line %s', (keyword, trust) => {
    describe('When the signature is verified', () => {
      it(`Then the trust is ${trust}`, async () => {
        // Arrange
        const ctx = gpgContext(status('GOODSIG K Who', `${keyword} 0 pgp`));

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result.trust).toBe(trust);
      });
    });
  });

  describe('Given a VALIDSIG status line', () => {
    describe('When the signature is verified', () => {
      it('Then the fingerprint and the primary key fingerprint are extracted', async () => {
        // Arrange
        const ctx = gpgContext(
          status('GOODSIG K Who', 'VALIDSIG FFFF 2024-01-01 1700000000 0 4 0 1 10 01 PPPP'),
        );

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ fingerprint: 'FFFF', primaryKeyFingerprint: 'PPPP' });
      });
    });
  });

  describe('Given a VALIDSIG status line without the primary key field', () => {
    describe('When the signature is verified', () => {
      it('Then the primary key fingerprint is empty', async () => {
        // Arrange
        const ctx = gpgContext(status('VALIDSIG FFFF d 1 0 4 0 1 10 01'));

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ fingerprint: 'FFFF', primaryKeyFingerprint: '' });
      });
    });
  });

  describe('Given a GOODSIG followed by a BADSIG-looking line without the gnupg prefix', () => {
    describe('When the signature is verified', () => {
      it('Then the unprefixed line is ignored', async () => {
        // Arrange
        const ctx = gpgContext(`${status('GOODSIG K One')}BADSIG K Ignored\n`);

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ result: 'G', key: 'K', signer: 'One' });
      });
    });
  });

  describe('Given a verifier printing no status but a diagnostic on stderr', () => {
    describe('When the signature is verified', () => {
      it('Then the result is N, the trust undefined and the output is the stderr', async () => {
        // Arrange
        const ctx = gpgContext('', 'gpg: no public key\n');

        // Act
        const result = await verifyCommitSignature(ctx, GPG_INPUT);

        // Assert
        expect(result).toEqual({
          result: 'N',
          trust: 'undefined',
          signer: '',
          key: '',
          fingerprint: '',
          primaryKeyFingerprint: '',
          output: 'gpg: no public key\n',
        });
      });
    });
  });

  describe('Given an openpgp signature and a configured gpg.program', () => {
    describe('When the signature is verified', () => {
      it('Then the program is run with the buffer file and the payload on stdin', async () => {
        // Arrange
        const rig = harness(() => ({ stdout: status('GOODSIG K Who') }));

        // Act
        await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: PGP_SIG,
          gpg: { program: "my gpg's" },
        });

        // Assert
        expect(rig.requests).toHaveLength(1);
        expect(rig.requests[0]).toMatchObject({
          command: "my gpg's",
          args: ['--keyid-format=long', '--status-fd=1', '--verify', rig.bufferPath, '-'],
          stderr: 'capture',
        });
        expect(rig.bufferPath).toMatch(new RegExp(`^${rig.ctx.layout.gitDir}/\\.git_vtag_tmp`));
        expect(rig.requests[0]?.stdin).toBe(PAYLOAD);
        expect(rig.requests[0]?.env).toEqual({ GIT_DIR: rig.ctx.layout.gitDir });
        expect(rig.seenBuffer).toEqual([PGP_SIG]);
      });
    });
  });

  describe('Given a verifier whose status line and report hold a byte that is not UTF-8', () => {
    describe('When the signature is verified', () => {
      it('Then the signer and the report keep the escape of that byte', async () => {
        // Arrange
        const rig = harness(() => ({
          stdout: status('GOODSIG K T\uDCE9 <t@x>'),
          stderr: 'gpg: caf\uDCE9\n',
        }));
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(rig.ctx, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        expect(result.signer).toBe('T\uDCE9 <t@x>');
        expect(result.output).toBe('gpg: caf\uDCE9\n');
      });
    });
  });

  describe('Given an openpgp signature whose armor holds a byte that is not UTF-8', () => {
    describe('When the signature is verified', () => {
      it('Then the buffer file holds that byte', async () => {
        // Arrange
        const rig = harness(() => ({ stdout: status('GOODSIG K Who') }));
        const armor = (byte: string): string =>
          `-----BEGIN PGP SIGNATURE-----\nComment: caf${byte}\n\nabc\n-----END PGP SIGNATURE-----\n`;
        const sut = verifyCommitSignature;

        // Act
        await sut(rig.ctx, { payload: PAYLOAD, signature: armor('\uDCE9') });

        // Assert
        expect(Buffer.from(rig.seenBytes[0] ?? []).toString('latin1')).toBe(armor('\xE9'));
      });
    });
  });

  describe('Given an openpgp signature and no configured program', () => {
    describe('When the signature is verified', () => {
      it('Then gpg runs', async () => {
        // Arrange
        const rig = harness(() => ({}));

        // Act
        await verifyCommitSignature(rig.ctx, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        expect(commandLine(rig.requests[0] as CommandRequest)).toMatch(/^gpg --keyid-format=long /);
      });
    });
  });

  describe('Given an x509 signature', () => {
    describe('When the signature is verified', () => {
      it('Then gpgsm runs even when gpg.program is configured, without the key id option it refuses', async () => {
        // Arrange
        const rig = harness(() => ({ stdout: status('GOODSIG K Who') }));

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: X509_SIG,
          gpg: { program: 'other' },
        });

        // Assert
        expect(rig.requests[0]).toMatchObject({
          command: 'gpgsm',
          args: ['--status-fd=1', '--verify', rig.bufferPath, '-'],
        });
        expect(result.result).toBe('G');
      });
    });
  });

  describe('Given an ssh signature and a principal found in the allowed signers', () => {
    describe('When the signature is verified', () => {
      it('Then the result is G with the principal, the fully trust and the fingerprint', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: 'a@b.c\n' }
            : { stdout: `Good "git" signature for a@b.c with ED25519 key ${FPR}\n` },
        );

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed', revocationFile: '/revoked' } },
        });

        // Assert
        expect(result).toEqual({
          result: 'G',
          trust: 'fully',
          signer: 'a@b.c',
          key: FPR,
          fingerprint: FPR,
          primaryKeyFingerprint: '',
          output: `Good "git" signature for a@b.c with ED25519 key ${FPR}\n`,
        });
        expect(rig.requests.map((r) => [r.command, r.args, r.stderr])).toEqual([
          [
            'ssh-keygen',
            ['-Y', 'find-principals', '-f', '/allowed', '-s', rig.bufferPath],
            'capture',
          ],
          [
            'ssh-keygen',
            [
              '-Y',
              'verify',
              '-n',
              'git',
              '-f',
              '/allowed',
              '-I',
              'a@b.c',
              '-s',
              rig.bufferPath,
              '-r',
              '/revoked',
            ],
            'capture',
          ],
        ]);
        expect(rig.requests[0]?.stdin).toBeUndefined();
        expect(rig.requests[1]?.stdin).toBe(PAYLOAD);
      });
    });
  });

  describe('Given an ssh signature, a program override and no revocation file', () => {
    describe('When the signature is verified', () => {
      it('Then the verify command has no -r and uses the program', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: 'a@b.c\n' }
            : { stdout: 'Good' },
        );

        // Act
        await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { program: 'sk', allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(rig.requests[1]).toMatchObject({
          command: 'sk',
          args: [
            '-Y',
            'verify',
            '-n',
            'git',
            '-f',
            '/allowed',
            '-I',
            'a@b.c',
            '-s',
            rig.bufferPath,
          ],
        });
      });
    });
  });

  describe('Given an ssh signature with two principals of which only the second verifies', () => {
    describe('When the signature is verified', () => {
      it('Then both are tried and the second one is reported', async () => {
        // Arrange
        const rig = harness((request) => {
          if (commandLine(request).includes('find-principals')) return { stdout: 'a@b.c\nd@e.f\n' };
          return commandLine(request).includes('d@e.f')
            ? { stdout: `Good "git" signature for d@e.f with ED25519 key ${FPR}\n` }
            : { exitCode: 255, stdout: 'Could not verify signature.\n' };
        });

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(rig.requests).toHaveLength(3);
        expect(result).toMatchObject({ result: 'G', signer: 'd@e.f' });
      });
    });
  });

  describe('Given an ssh signature with two principals that both verify', () => {
    describe('When the signature is verified', () => {
      it('Then the first verifying principal stops the search', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: 'a@b.c\nd@e.f\n' }
            : { stdout: `Good "git" signature for a@b.c with ED25519 key ${FPR}\n` },
        );

        // Act
        await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(rig.requests).toHaveLength(2);
      });
    });
  });

  describe('Given an ssh signature whose verification fails', () => {
    describe('When the signature is verified', () => {
      it('Then the result is B with the never trust, and the search errors sit between both outputs', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: 'a@b.c\n', stderr: 'search warned\n' }
            : {
                exitCode: 255,
                stdout: 'Could not verify signature.\n',
                stderr: 'Signature verification failed: incorrect signature\n',
              },
        );

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(result).toMatchObject({
          result: 'B',
          trust: 'never',
          signer: '',
          key: '',
          output:
            'Could not verify signature.\nsearch warned\nSignature verification failed: incorrect signature\n',
        });
      });
    });
  });

  describe('Given an ssh signature whose key matches no principal', () => {
    describe('When the signature is verified', () => {
      it('Then the key is reported with the undefined trust and no notice is added to what the verifier wrote', async () => {
        // Arrange
        const rig = harness((request) => {
          if (commandLine(request).includes('find-principals')) {
            return { exitCode: 255, stderr: 'sig_find_principals: not found\n' };
          }
          return { stdout: `Good "git" signature with ED25519 key ${FPR}\n` };
        });

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(result).toEqual({
          result: 'G',
          trust: 'undefined',
          signer: '',
          key: FPR,
          fingerprint: FPR,
          primaryKeyFingerprint: '',
          output: `Good "git" signature with ED25519 key ${FPR}\nsig_find_principals: not found\n`,
        });
        expect(rig.requests[1]).toMatchObject({
          command: 'ssh-keygen',
          args: ['-Y', 'check-novalidate', '-n', 'git', '-s', rig.bufferPath],
        });
        expect(rig.requests[1]?.stdin).toBe(PAYLOAD);
      });
    });
  });

  describe('Given an ssh signature that no key check accepts', () => {
    describe('When the signature is verified', () => {
      it('Then the result is B with the never trust, and the search errors sit between both outputs', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: '', stderr: 'search warned\n' }
            : { exitCode: 255, stdout: 'Could not verify signature.\n', stderr: 'bad\n' },
        );

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(result).toMatchObject({
          result: 'B',
          trust: 'never',
          output: 'Could not verify signature.\nsearch warned\nbad\n',
        });
      });
    });
  });

  describe('Given an ssh-keygen too old for find-principals', () => {
    describe('When the signature is verified', () => {
      it('Then the result is N and nothing else runs', async () => {
        // Arrange
        const rig = harness(() => ({ exitCode: 1, stderr: 'usage: ssh-keygen ...\n' }));

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(result.result).toBe('N');
        expect(rig.requests).toHaveLength(1);
      });
    });
  });

  describe('Given an ssh signature and no allowed signers file', () => {
    describe('When the signature is verified', () => {
      it('Then the result is N and no verifier runs', async () => {
        // Arrange
        const rig = harness(() => ({}));

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
        });

        // Assert
        expect(result.result).toBe('N');
        expect(rig.requests).toHaveLength(0);
      });
    });
  });

  describe('Given a context without a command runner', () => {
    describe('When the signature is verified', () => {
      it('Then the result is N with empty fields and undefined trust', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await verifyCommitSignature(ctx, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        expect(result).toMatchObject({ result: 'N', trust: 'undefined', output: '' });
      });
    });
  });

  describe('Given a signature in no known format', () => {
    describe('When the signature is verified', () => {
      it('Then the result is N and no verifier runs', async () => {
        // Arrange
        const rig = harness(() => ({}));

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: 'garbage',
        });

        // Assert
        expect(result.result).toBe('N');
        expect(rig.requests).toHaveLength(0);
      });
    });
  });

  describe.each([
    ['the runner throws', 'throw' as const],
    ['the shell reports command not found', { exitCode: 127, stderr: 'sh: gpg: not found\n' }],
    ['the shell reports not executable', { exitCode: 126, stderr: 'sh: gpg: denied\n' }],
  ])('Given %s', (_title, outcome) => {
    describe('When an openpgp signature is verified', () => {
      it('Then the result is N with empty output and the buffer is removed', async () => {
        // Arrange
        const rig = harness(() => outcome);

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: PGP_SIG,
        });

        // Assert
        expect(result).toMatchObject({ result: 'N', trust: 'undefined', output: '' });
        expect(await rig.ctx.fs.exists(rig.bufferPath)).toBe(false);
      });
    });
  });

  describe.each([
    {
      label: 'searches the allowed signers',
      gpg: { ssh: { allowedSignersFile: '/w\uDCE9/allowed' } },
      steps: ['find-principals'],
    },
    {
      label: 'reads the revocation file',
      gpg: { ssh: { allowedSignersFile: '/allowed', revocationFile: '/w\uDCE9/revoked' } },
      steps: ['find-principals', 'verify'],
    },
  ])('Given a good ssh signature and a verifier that cannot start where it $label', (row) => {
    describe('When the signature is verified', () => {
      it('Then it never reads as good, and no other check stands in', async () => {
        // Arrange
        const rig = harness((request) => {
          if (request.args?.some((arg) => arg.includes('\uDCE9'))) return { exitCode: 127 };
          return commandLine(request).includes('find-principals')
            ? { stdout: 'a@b.c\n' }
            : { stdout: `Good "git" signature with ED25519 key ${FPR}\n` };
        });
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: row.gpg,
        });

        // Assert
        expect(result).toStrictEqual({
          result: 'B',
          trust: 'never',
          signer: '',
          key: '',
          fingerprint: '',
          primaryKeyFingerprint: '',
          output: '',
        });
        expect(rig.requests.map((request) => request.args?.[1])).toStrictEqual(row.steps);
      });
    });
  });

  describe('Given the ssh verifier cannot be executed', () => {
    describe('When an ssh signature is verified', () => {
      it('Then the result is B with the never trust and empty output', async () => {
        // Arrange
        const rig = harness(() => 'throw');

        // Act
        const result = await verifyCommitSignature(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(result).toMatchObject({ result: 'B', trust: 'never', output: '' });
      });
    });
  });

  describe('Given a runner aborted through the context signal', () => {
    describe('When the signature is verified', () => {
      it('Then it rejects as an aborted operation and the buffer is removed', async () => {
        // Arrange
        const controller = new AbortController();
        const rig = harness(() => {
          controller.abort();
          return 'throw';
        });
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(
          { ...rig.ctx, signal: controller.signal },
          { payload: PAYLOAD, signature: PGP_SIG },
        ).catch((error: unknown) => error);

        // Assert
        expect(abortCode(result)).toBe('OPERATION_ABORTED');
        expect(await rig.ctx.fs.exists(rig.bufferPath)).toBe(false);
      });
    });
  });

  describe('Given an ssh verification whose signal aborts while the first verifier runs', () => {
    describe('When the signature is verified', () => {
      it('Then it rejects as an aborted operation, spawns nothing further and removes the buffer', async () => {
        // Arrange
        const controller = new AbortController();
        const rig = harness(() => {
          controller.abort();
          return { exitCode: 128 };
        });
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(
          { ...rig.ctx, signal: controller.signal },
          {
            payload: PAYLOAD,
            signature: SSH_SIG,
            gpg: { ssh: { allowedSignersFile: '/allowed' } },
          },
        ).catch((error: unknown) => error);

        // Assert
        expect(abortCode(result)).toBe('OPERATION_ABORTED');
        expect(rig.requests).toHaveLength(1);
        expect(await rig.ctx.fs.exists(rig.bufferPath)).toBe(false);
      });
    });
  });

  describe('Given a signal that aborted before verification', () => {
    describe('When the signature is verified', () => {
      it('Then it rejects as an aborted operation without spawning a verifier', async () => {
        // Arrange
        const controller = new AbortController();
        controller.abort();
        const rig = harness(() => ({}));
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(
          { ...rig.ctx, signal: controller.signal },
          { payload: PAYLOAD, signature: PGP_SIG },
        ).catch((error: unknown) => error);

        // Assert
        expect(abortCode(result)).toBe('OPERATION_ABORTED');
        expect(rig.requests).toEqual([]);
      });
    });
  });

  describe('Given a context signal', () => {
    describe('When the signature is verified', () => {
      it('Then the signal is passed to the runner', async () => {
        // Arrange
        const rig = harness(() => ({}));
        const signal = new AbortController().signal;

        // Act
        await verifyCommitSignature(
          { ...rig.ctx, signal },
          { payload: PAYLOAD, signature: PGP_SIG },
        );

        // Assert
        expect(rig.requests[0]?.signal).toBe(signal);
      });
    });
  });

  describe('Given a successful verification', () => {
    describe('When it completes', () => {
      it('Then the git dir holds exactly what it held before', async () => {
        // Arrange
        const rig = harness(() => ({ stdout: status('GOODSIG K Who'), stderr: 'note\n' }));
        await rig.ctx.fs.write(`${rig.ctx.layout.gitDir}/HEAD`, enc('ref: refs/heads/main\n'));
        const before = await rig.ctx.fs.readdir(rig.ctx.layout.gitDir);

        // Act
        await verifyCommitSignature(rig.ctx, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        expect(await rig.ctx.fs.readdir(rig.ctx.layout.gitDir)).toEqual(before);
      });
    });
  });

  describe('Given a runner that fails the removal of the buffer', () => {
    describe('When the signature is verified', () => {
      it('Then the removal error surfaces rather than being swallowed', async () => {
        // Arrange
        const rig = harness(() => ({}));
        const failing = {
          ...rig.ctx,
          fs: {
            ...rig.ctx.fs,
            read: rig.ctx.fs.read.bind(rig.ctx.fs),
            writeExclusive: rig.ctx.fs.writeExclusive.bind(rig.ctx.fs),
            rm: async () => {
              throw new Error('disk on fire');
            },
          },
        } as Context;

        // Act
        const act = verifyCommitSignature(failing, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        await expect(act).rejects.toThrow('disk on fire');
      });
    });
  });

  describe('Given a runner returning no stderr', () => {
    describe('When the signature is verified', () => {
      it('Then the output is empty', async () => {
        // Arrange
        const ctx = createMemoryContext({
          command: { run: async () => ({ exitCode: 0 }) },
        });

        // Act
        const result = await verifyCommitSignature(ctx, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        expect(result.output).toBe('');
      });
    });
  });

  describe('Given a file planted at the first name drawn for the buffer', () => {
    describe('When the signature is verified', () => {
      it('Then the planted file stays untouched and the verifier reads the signature elsewhere', async () => {
        // Arrange
        const rig = harness(() => ({ stdout: status('GOODSIG K Who') }));
        const planted = `${rig.ctx.layout.gitDir}/.git_vtag_tmpAAAAAA`;
        await rig.ctx.fs.write(planted, enc('precious'));
        const draws = [0, 0, 0, 0, 0, 0];
        vi.spyOn(Math, 'random').mockImplementation(() => draws.shift() ?? 0.5);

        // Act
        await verifyCommitSignature(rig.ctx, GPG_INPUT);

        // Assert
        expect(new TextDecoder().decode(await rig.ctx.fs.read(planted))).toBe('precious');
        expect(rig.bufferPath).toBe(planted.replace('AAAAAA', 'f'.repeat(6)));
        expect(rig.seenBuffer).toEqual([PGP_SIG]);
      });
    });
  });

  describe('Given a context without a signal', () => {
    describe('When the signature is verified', () => {
      it('Then the spawn request names no signal', async () => {
        // Arrange
        const rig = harness(() => ({}));
        const sut = verifyCommitSignature;

        // Act
        await sut(rig.ctx, { payload: PAYLOAD, signature: PGP_SIG });

        // Assert
        expect(Object.keys(rig.requests[0] ?? {})).not.toContain('signal');
      });
    });
  });

  describe('Given a signal that aborts while the only verifier runs', () => {
    describe('When the signature is verified', () => {
      it('Then it rejects as an aborted operation instead of reporting the verdict', async () => {
        // Arrange
        const controller = new AbortController();
        const rig = harness(() => {
          controller.abort();
          return { stdout: status('GOODSIG K Jane') };
        });
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(
          { ...rig.ctx, signal: controller.signal },
          { payload: PAYLOAD, signature: PGP_SIG },
        ).catch((error: unknown) => error);

        // Assert
        expect(abortCode(result)).toBe('OPERATION_ABORTED');
      });
    });
  });

  describe('Given a GOODSIG status line with an empty key field', () => {
    describe('When the signature is verified', () => {
      it('Then the key is empty and the signer follows the second separator', async () => {
        // Arrange
        const ctx = gpgContext(status('GOODSIG  Jane Doe'));
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ result: 'G', key: '', signer: 'Jane Doe' });
      });
    });
  });

  describe('Given a status line whose prefix differs from the gnupg one', () => {
    describe('When the signature is verified', () => {
      it('Then the line is ignored', async () => {
        // Arrange
        const ctx = gpgContext('[GNUPG;] GOODSIG K Jane\n');
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ result: 'N', key: '', signer: '' });
      });
    });
  });

  describe('Given an unknown status keyword after a VALIDSIG line', () => {
    describe('When the signature is verified', () => {
      it('Then the fingerprints of the VALIDSIG line are kept', async () => {
        // Arrange
        const ctx = gpgContext(
          status('GOODSIG K Jane', 'VALIDSIG FFFF d 1 0 4 0 1 10 01 PPPP', 'KEY_CONSIDERED ZZZZ 0'),
        );
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ fingerprint: 'FFFF', primaryKeyFingerprint: 'PPPP' });
      });
    });
  });

  describe('Given an ssh principal whose verification prints a key without a principal', () => {
    describe('When the signature is verified', () => {
      it('Then the key is reported with no signer and the undefined trust', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: 'alice\n' }
            : { stdout: `Good "git" signature with ED25519 key ${FPR}\n` },
        );
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(result).toMatchObject({ result: 'G', trust: 'undefined', signer: '', key: FPR });
      });
    });
  });

  describe('Given an ssh signature with two principals of which the first prints no good signature', () => {
    describe('When the signature is verified', () => {
      it('Then the second principal is still tried and reported', async () => {
        // Arrange
        const rig = harness((request) => {
          if (commandLine(request).includes('find-principals')) return { stdout: 'alice\nbob\n' };
          return commandLine(request).includes('-I bob')
            ? { stdout: `Good "git" signature for bob with ED25519 key ${FPR}\n` }
            : { stdout: 'weird output\n' };
        });
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(rig.requests).toHaveLength(3);
        expect(result).toMatchObject({ result: 'G', signer: 'bob' });
      });
    });
  });

  describe('Given ssh-keygen finding principals with a failure that is no usage error', () => {
    describe('When the signature is verified', () => {
      it('Then its stdout is not trusted and the key is checked without a principal', async () => {
        // Arrange
        const rig = harness((request) => {
          if (commandLine(request).includes('find-principals')) {
            return { exitCode: 1, stdout: 'alice\n', stderr: 'no matching principal\n' };
          }
          return { stdout: `Good "git" signature with ED25519 key ${FPR}\n` };
        });
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(rig.requests.map((request) => request.args?.[1])).toEqual([
          'find-principals',
          'check-novalidate',
        ]);
        expect(result).toMatchObject({ result: 'G', trust: 'undefined', signer: '' });
      });
    });
  });

  describe('Given ssh-keygen listing one principal followed by a newline whose verification fails', () => {
    describe('When the signature is verified', () => {
      it('Then no empty principal is tried and the signature is bad', async () => {
        // Arrange
        const rig = harness((request) =>
          commandLine(request).includes('find-principals')
            ? { stdout: 'alice\n' }
            : { exitCode: 255, stdout: 'Could not verify signature.\n' },
        );
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(rig.ctx, {
          payload: PAYLOAD,
          signature: SSH_SIG,
          gpg: { ssh: { allowedSignersFile: '/allowed' } },
        });

        // Assert
        expect(rig.requests).toHaveLength(2);
        expect(result).toMatchObject({ result: 'B', trust: 'never' });
      });
    });
  });

  const EMPTY_VERDICT = {
    result: 'N',
    key: '',
    signer: '',
    fingerprint: '',
    primaryKeyFingerprint: '',
    trust: 'undefined',
  } as const;

  describe.each([
    { keyword: 'GOODSIG' },
    { keyword: 'BADSIG' },
    { keyword: 'ERRSIG' },
    { keyword: 'EXPSIG' },
    { keyword: 'EXPKEYSIG' },
    { keyword: 'REVKEYSIG' },
  ])('Given a $keyword status line with nothing after the keyword', ({ keyword }) => {
    describe('When the signature is verified', () => {
      it('Then it names no signature, as git matches the keyword with its trailing space', async () => {
        // Arrange
        const ctx = gpgContext(`[GNUPG:] ${keyword}\n`);
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject(EMPTY_VERDICT);
      });
    });
  });

  describe.each([
    {
      label: 'a key and no signer',
      stdout: '[GNUPG:] GOODSIG K\n',
      expected: { result: 'G', key: 'K\n', signer: '' },
    },
    {
      label: 'a key whose line break runs into the next status line',
      stdout: '[GNUPG:] GOODSIG K\n[GNUPG:] TRUST_FULLY 0 pgp\n',
      expected: {
        result: 'G',
        key: 'K\n[GNUPG:]',
        signer: 'TRUST_FULLY 0 pgp',
        trust: 'undefined',
      },
    },
    {
      label: 'a key whose line break runs into a plain line',
      stdout: '[GNUPG:] GOODSIG K\nfoo bar\n',
      expected: { result: 'G', key: 'K\nfoo', signer: 'bar' },
    },
    {
      label: 'an empty signer, which swallows the next line',
      stdout: '[GNUPG:] GOODSIG K\n[GNUPG:] \n[GNUPG:] REVKEYSIG K J\n',
      expected: { result: 'G', key: 'K\n[GNUPG:]', signer: '' },
    },
    {
      label: 'an ERRSIG key running into a trust line that is still read',
      stdout: '[GNUPG:] ERRSIG K\n[GNUPG:] TRUST_FULLY 0 pgp\n',
      expected: { result: 'E', key: 'K\n[GNUPG:]', signer: '', trust: 'fully' },
    },
  ])('Given a status stream with $label', ({ stdout, expected }) => {
    describe('When the signature is verified', () => {
      it('Then the fields are read as git reads them', async () => {
        // Arrange
        const ctx = gpgContext(stdout);
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject(expected);
      });
    });
  });

  describe.each([
    {
      label: 'a GOODSIG then a BADSIG',
      stdout: status('GOODSIG K1 J1', 'BADSIG K2 J2'),
      trust: 'undefined',
    },
    {
      label: 'a BADSIG then a GOODSIG',
      stdout: status('BADSIG K1 J1', 'GOODSIG K2 J2'),
      trust: 'undefined',
    },
    {
      label: 'a trust level git does not know',
      stdout: status('GOODSIG K J', 'TRUST_BOGUS 0'),
      trust: 'undefined',
    },
    {
      label: 'a trust level followed by a tab',
      stdout: '[GNUPG:] GOODSIG K J\n[GNUPG:] TRUST_FULLY\t0\n',
      trust: 'undefined',
    },
    {
      label: 'a known trust level then one glued to a digit',
      stdout: status('GOODSIG K J', 'TRUST_FULLY 0', 'TRUST_FULLY0'),
      trust: 'fully',
    },
  ])('Given a status stream with $label', ({ stdout, trust }) => {
    describe('When the signature is verified', () => {
      it('Then the verdict is an error with no field but the trust read so far', async () => {
        // Arrange
        const ctx = gpgContext(stdout);
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject({ ...EMPTY_VERDICT, result: 'E', trust });
      });
    });
  });

  describe.each([
    {
      label: 'a fingerprint with no further field',
      line: 'VALIDSIG FFFF',
      expected: { fingerprint: 'FFFF\n', primaryKeyFingerprint: '' },
    },
    {
      label: 'a primary key followed by more words',
      line: 'VALIDSIG FFFF d 1 0 4 0 1 10 01 PPPP extra',
      expected: { fingerprint: 'FFFF', primaryKeyFingerprint: 'PPPP extra' },
    },
    {
      label: 'an empty fingerprint',
      line: 'VALIDSIG  d 1 0 4 0 1 10 01 PPPP',
      expected: { fingerprint: '', primaryKeyFingerprint: 'PPPP' },
    },
  ])('Given a VALIDSIG line with $label', ({ line, expected }) => {
    describe('When the signature is verified', () => {
      it('Then the fingerprints are read as git reads them', async () => {
        // Arrange
        const ctx = gpgContext(status('GOODSIG K J', line));
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject(expected);
      });
    });
  });

  const sshVerdict = (
    stdout: string,
    options: { readonly exit?: number; readonly stderr?: string; readonly find?: 'alice' | 'none' },
  ) => {
    const rig = harness((request) => {
      if (commandLine(request).includes('find-principals')) {
        return options.find === 'none'
          ? { exitCode: 1, stderr: 'no matching principal\n' }
          : { stdout: 'alice\n' };
      }
      return { exitCode: options.exit ?? 0, stdout, stderr: options.stderr ?? '' };
    });
    return verifyCommitSignature(rig.ctx, {
      payload: PAYLOAD,
      signature: SSH_SIG,
      gpg: { ssh: { allowedSignersFile: '/allowed' } },
    });
  };

  describe.each([
    {
      label: 'no key',
      stdout: 'Good "git" signature for alice with ED25519\n',
      expected: { result: 'B', signer: 'alice', trust: 'fully', key: '', fingerprint: '' },
    },
    {
      label: 'an empty key',
      stdout: 'Good "git" signature for alice with ED25519 key \n',
      expected: { result: 'B', signer: 'alice', trust: 'fully', key: '' },
    },
    {
      label: 'no algorithm separator',
      stdout: 'Good "git" signature for alice\n',
      expected: { result: 'B', signer: '', trust: 'never', key: '' },
    },
    {
      label: 'a principal containing the separator',
      stdout: 'Good "git" signature for a with b with ED25519 key SHA256:abc\n',
      expected: { result: 'G', signer: 'a with b', key: 'SHA256:abc', fingerprint: 'SHA256:abc' },
    },
    {
      label: 'a fingerprint repeating the key marker',
      stdout: 'Good "git" signature for alice with ED25519 key SHA256:abc key x\n',
      expected: { result: 'G', signer: 'alice', key: 'SHA256:abc key x' },
    },
    {
      label: 'a key marker inside a word',
      stdout: 'Good "git" signature for alice with monkey SHA256:x\n',
      expected: { result: 'G', signer: 'alice', key: 'SHA256:x' },
    },
    {
      label: 'a separator after the key',
      stdout:
        'Good "git" signature for alice with ED25519 key SHA256:q with X key SHA256:abc with z\n',
      expected: {
        result: 'B',
        signer: 'alice with ED25519 key SHA256:q with X key SHA256:abc',
        key: '',
      },
    },
    {
      label: 'an empty principal',
      stdout: 'Good "git" signature for  with ED25519 key SHA256:x\n',
      expected: { result: 'G', signer: '', trust: 'fully', key: 'SHA256:x' },
    },
    {
      label: 'leading blank lines',
      stdout: '\n\n\nGood "git" signature for al with ED25519 key SHA256:x\n',
      expected: { result: 'G', signer: 'al', trust: 'fully', key: 'SHA256:x' },
    },
    {
      label: 'leading lines holding only blanks',
      stdout: '\r\n\t\n \nGood "git" signature for al with ED25519 key SHA256:x\n',
      expected: { result: 'G', signer: 'al', trust: 'fully', key: 'SHA256:x' },
    },
    {
      label: 'trailing blanks',
      stdout: 'Good "git" signature for alice with ED25519 key SHA256:abc \t\r\n',
      expected: { result: 'G', signer: 'alice', key: 'SHA256:abc' },
    },
    {
      label: 'a trailing separator',
      stdout: 'Good "git" signature for alice with ED25519 key SHA256:q with \n',
      expected: { result: 'G', signer: 'alice', key: 'SHA256:q with' },
    },
  ])('Given ssh-keygen printing a principal line with $label', ({ stdout, expected }) => {
    describe('When the signature is verified', () => {
      it('Then the verdict is the one git reaches', async () => {
        // Arrange
        const sut = sshVerdict;

        // Act
        const result = await sut(stdout, {});

        // Assert
        expect(result).toMatchObject(expected);
      });
    });
  });

  describe.each([
    {
      label: 'a good line without a key',
      stdout: 'Good "git" signature with ED25519\n',
      expected: { result: 'B', trust: 'undefined', key: '' },
    },
    {
      label: 'a good line whose key marker opens the line',
      stdout: 'Good "git" signature with key SHA256:x\n',
      expected: { result: 'G', trust: 'undefined', key: 'SHA256:x' },
    },
    {
      label: 'a good line after a blank line',
      stdout: '\nGood "git" signature with ED25519 key SHA256:x\n',
      expected: { result: 'G', trust: 'undefined', key: 'SHA256:x' },
    },
    {
      label: 'a refusal that exits cleanly',
      stdout: 'Could not verify signature\n',
      expected: { result: 'B', trust: 'never', key: '' },
    },
    {
      label: 'a good line cut short by a trailing separator',
      stdout: 'Good "git" signature with \n',
      expected: { result: 'B', trust: 'never', key: '' },
    },
  ])('Given a key matching no principal and ssh-keygen printing $label', ({ stdout, expected }) => {
    describe('When the signature is verified', () => {
      it('Then the verdict is the one git reaches', async () => {
        // Arrange
        const sut = sshVerdict;

        // Act
        const result = await sut(stdout, { find: 'none' });

        // Assert
        expect(result).toMatchObject(expected);
      });
    });
  });

  describe('Given ssh-keygen printing a key line without a line break and a warning on stderr', () => {
    describe('When the signature is verified', () => {
      it('Then the warning is not part of the fingerprint', async () => {
        // Arrange
        const sut = sshVerdict;

        // Act
        const result = await sut('Good "git" signature with ED25519 key SHA256:abc', {
          find: 'none',
          stderr: 'warn\n',
        });

        // Assert
        expect(result).toMatchObject({ result: 'G', key: 'SHA256:abc', fingerprint: 'SHA256:abc' });
      });
    });
  });

  describe.each([
    {
      label: 'a key ending in a line break before the signer',
      stdout: '[GNUPG:] GOODSIG K\n Jane\n',
      expected: { result: 'G', key: 'K\n', signer: 'Jane' },
    },
    {
      label: 'the gnupg prefix in the middle of a line',
      stdout: 'foo [GNUPG:] GOODSIG K Jane\n',
      expected: { result: 'N', key: '', signer: '' },
    },
    {
      label: 'a status that opens with a line break',
      stdout: '[GNUPG:] \n[GNUPG:] GOODSIG K Jane\n',
      expected: { result: 'N', key: '', signer: '' },
    },
  ])('Given a status stream with $label', ({ stdout, expected }) => {
    describe('When the signature is verified', () => {
      it('Then the verdict is the one git reaches', async () => {
        // Arrange
        const ctx = gpgContext(stdout);
        const sut = verifyCommitSignature;

        // Act
        const result = await sut(ctx, GPG_INPUT);

        // Assert
        expect(result).toMatchObject(expected);
      });
    });
  });

  describe.each([
    {
      label: 'a blank stdout',
      stdout: '\n',
      stderr: 'Good "git" signature with ED25519 key SHA256:x\n',
      expected: { result: 'G', trust: 'undefined', key: 'SHA256:x' },
    },
    {
      label: 'a stdout of blanks',
      stdout: '  \n',
      stderr: 'Good "git" signature for al with ED25519 key SHA256:x\n',
      expected: { result: 'G', signer: 'al', trust: 'fully', key: 'SHA256:x' },
    },
  ])(
    'Given ssh-keygen printing the good line on stderr after $label',
    ({ stdout, stderr, expected }) => {
      describe('When the signature is verified', () => {
        it('Then the verdict is the one git reaches', async () => {
          // Arrange
          const sut = sshVerdict;

          // Act
          const result = await sut(stdout, { stderr });

          // Assert
          expect(result).toMatchObject(expected);
        });
      });
    },
  );
});
