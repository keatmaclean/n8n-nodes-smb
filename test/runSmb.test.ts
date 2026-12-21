/**
 * Exercises the real child-process wrapper against a stand-in `smbclient`
 * shell script placed first on PATH. POSIX only.
 */
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { SmbError, runSmb, validateCredentials } from '../nodes/Smb/smbClient';
import type { SmbErrorCode } from '../nodes/Smb/smbClient';
import { testCredentials } from './fakeSmb';

const isPosix = process.platform !== 'win32';
const originalPath = process.env.PATH;
const cleanup: string[] = [];

afterEach(async () => {
	process.env.PATH = originalPath;
	for (const d of cleanup.splice(0)) await rm(d, { recursive: true, force: true });
});

/** Install a fake smbclient whose body is `script`; returns the capture directory. */
async function installFake(script: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'fake-smbclient-'));
	cleanup.push(dir);
	const body = `#!/bin/sh
CAP='${dir}'
printf '%s\\n' "$@" > "$CAP/args"
printf 'USER=%s\\nPASSWD=%s\\nHOME=%s\\n' "$USER" "$PASSWD" "$HOME" > "$CAP/env"
env > "$CAP/fullenv"
${script}
`;
	await writeFile(join(dir, 'smbclient'), body);
	await chmod(join(dir, 'smbclient'), 0o755);
	process.env.PATH = `${dir}:${originalPath}`;
	return dir;
}

async function expectCode(promise: Promise<unknown>, code: SmbErrorCode): Promise<SmbError> {
	try {
		await promise;
	} catch (e) {
		assert.ok(e instanceof SmbError, `expected SmbError, got ${String(e)}`);
		assert.equal(e.code, code);
		return e;
	}
	assert.fail('expected rejection');
}

describe('runSmb', { skip: !isPosix }, () => {
	it('passes the password only via the environment, never in argv', async () => {
		const cap = await installFake('echo "  . D 0 Mon Jan 15 09:30:05 2024"; exit 0');
		const cred = testCredentials({ password: 'p@ss;w0rd "quoted" $HOME', domain: 'CORP' });
		const res = await runSmb(cred, ['ls "*"']);
		assert.equal(res.exitCode, 0);

		const args = (await readFile(join(cap, 'args'), 'utf8')).trimEnd().split('\n');
		assert.ok(!args.join('\n').includes('p@ss'), 'password leaked into argv');
		assert.ok(!args.join('\n').includes(cred.username + '%'), 'user%pass form used');
		assert.deepEqual(args.slice(0, 6), [
			'//fs.test/private',
			'--option=client min protocol=SMB2',
			'-p',
			'445',
			'-c',
			'ls "*"',
		]);
		// The user NAME is on the command line (not a secret) so a wrong password cannot fall back to
		// an anonymous guest session. The password is not.
		assert.deepEqual(args.slice(6), ['-W', 'CORP', '--user=svc']);

		const env = await readFile(join(cap, 'env'), 'utf8');
		assert.match(env, /^USER=svc$/m);
		assert.ok(env.includes('PASSWD=p@ss;w0rd "quoted" $HOME'));
	});

	it('joins several commands into one session and honours protocol, port and encryption', async () => {
		const cap = await installFake('exit 0');
		await runSmb(testCredentials({ port: 4450, minProtocol: 'SMB3', requireEncryption: true }), ['recurse ON', 'ls "a\\*"']);
		const args = (await readFile(join(cap, 'args'), 'utf8')).trimEnd().split('\n');
		assert.ok(args.includes('--option=client min protocol=SMB3'));
		assert.equal(args[args.indexOf('-p') + 1], '4450');
		assert.equal(args[args.indexOf('-c') + 1], 'recurse ON; ls "a\\*"');
		// `-e` no longer exists in current smbclient; encryption is enforced through this option.
		assert.ok(args.includes('--option=client smb encrypt=required'));
		assert.ok(!args.includes('-e'));
	});

	it('does not require encryption unless asked', async () => {
		const cap = await installFake('exit 0');
		await runSmb(testCredentials(), ['ls']);
		const args = (await readFile(join(cap, 'args'), 'utf8')).trimEnd().split('\n');
		assert.ok(!args.some((a) => a.includes('encrypt')));
	});

	it('uses -N and omits PASSWD and --user for empty passwords (guest shares)', async () => {
		const cap = await installFake('exit 0');
		await runSmb(testCredentials({ password: '' }), ['ls']);
		const args = (await readFile(join(cap, 'args'), 'utf8')).split('\n');
		assert.ok(args.includes('-N'));
		// --user with an empty password breaks guest logins, so it must not be sent.
		assert.ok(!args.some((a) => a.startsWith('--user')));
		assert.match(await readFile(join(cap, 'env'), 'utf8'), /^PASSWD=$/m);
	});

	it('names the user on the command line when a password is set', async () => {
		const cap = await installFake('exit 0');
		await runSmb(testCredentials({ username: 'svc account' }), ['ls']);
		const args = (await readFile(join(cap, 'args'), 'utf8')).trimEnd().split('\n');
		assert.ok(args.includes('--user=svc account'));
		assert.ok(!args.join('\n').includes('hunter2'));
	});

	it('does not leak unrelated n8n environment variables to the child', async () => {
		const cap = await installFake('exit 0');
		process.env.N8N_ENCRYPTION_KEY = 'super-secret-key';
		process.env.DB_POSTGRESDB_PASSWORD = 'db-secret';
		try {
			await runSmb(testCredentials(), ['ls']);
		} finally {
			delete process.env.N8N_ENCRYPTION_KEY;
			delete process.env.DB_POSTGRESDB_PASSWORD;
		}
		const full = await readFile(join(cap, 'fullenv'), 'utf8');
		assert.ok(!full.includes('super-secret-key'));
		assert.ok(!full.includes('db-secret'));
	});

	it('redacts the password if smbclient echoes it', async () => {
		await installFake('echo "debug: using hunter2-secret now"; exit 0');
		const res = await runSmb(testCredentials(), ['ls']);
		assert.ok(!res.output.includes('hunter2-secret'));
		assert.ok(res.output.includes('***'));
	});

	it('maps connection-level failures to specific errors', async () => {
		await installFake('echo "session setup failed: NT_STATUS_LOGON_FAILURE"; exit 1');
		await expectCode(runSmb(testCredentials(), ['ls']), 'AUTH');

		await installFake('echo "tree connect failed: NT_STATUS_BAD_NETWORK_NAME"; exit 1');
		await expectCode(runSmb(testCredentials(), ['ls']), 'SHARE');

		await installFake('echo "do_connect: Connection to fs.test failed (Error NT_STATUS_CONNECTION_REFUSED)"; exit 1');
		await expectCode(runSmb(testCredentials(), ['ls']), 'CONNECTION');

		await installFake('echo "Connection to fs.test failed"; exit 1');
		await expectCode(runSmb(testCredentials(), ['ls']), 'CONNECTION');
	});

	it('gives an actionable message when the host name cannot be reached or resolved', async () => {
		await installFake('echo "do_connect: Connection to nosuchhost.invalid failed (Error NT_STATUS_UNSUCCESSFUL)"; exit 1');
		const err = await expectCode(runSmb(testCredentials(), ['ls']), 'CONNECTION');
		assert.match(err.message, /host name, port and network/);
		assert.ok(!err.message.includes('NT_STATUS'));
	});

	it('explains a failed encryption requirement', async () => {
		await installFake('echo "Encryption required and server doesn\'t support SMB3 encryption - failing connect"; exit 1');
		const err = await expectCode(runSmb(testCredentials({ requireEncryption: true }), ['ls']), 'UNSUPPORTED');
		assert.match(err.message, /Require Encryption/);
	});

	it('returns command-level errors to the caller instead of throwing', async () => {
		await installFake('echo "NT_STATUS_NO_SUCH_FILE listing \\\\x\\\\*"; exit 1');
		const res = await runSmb(testCredentials(), ['ls "x\\*"']);
		assert.match(res.output, /NT_STATUS_NO_SUCH_FILE/);
		assert.equal(res.exitCode, 1);
	});

	it('throws a generic error for a failing exit code with no recognisable output', async () => {
		await installFake('echo "something odd"; exit 3');
		const err = await expectCode(runSmb(testCredentials(), ['ls']), 'OTHER');
		assert.match(err.message, /exit code 3/);
	});

	it('reports a missing smbclient binary clearly', async () => {
		const empty = await mkdtemp(join(tmpdir(), 'empty-path-'));
		cleanup.push(empty);
		process.env.PATH = empty;
		const err = await expectCode(runSmb(testCredentials(), ['ls']), 'MISSING_BINARY');
		assert.match(err.message, /samba-client/);
	});

	it('kills a hung smbclient at the timeout', async () => {
		await installFake('sleep 10');
		const started = Date.now();
		await expectCode(runSmb(testCredentials({ timeoutMs: 300 }), ['ls']), 'TIMEOUT');
		assert.ok(Date.now() - started < 5000);
	});

	it('does not wait on stdin', async () => {
		await installFake('cat > /dev/null; echo done; exit 0');
		const res = await runSmb(testCredentials({ timeoutMs: 3000 }), ['ls']);
		assert.match(res.output, /done/);
	});
});

describe('validateCredentials', () => {
	const good = { host: 'fs.example.com', share: 'private', username: 'svc', password: 'x' };

	it('accepts a minimal credential and applies defaults', () => {
		const c = validateCredentials(good);
		assert.equal(c.port, 445);
		assert.equal(c.minProtocol, 'SMB2');
		assert.equal(c.timeoutMs, 120_000);
		assert.deepEqual(c.baseSegments, []);
		assert.equal(c.requireEncryption, false);
		assert.equal(c.parallelSessions, 1);
	});

	it('accepts parallel sessions from 1 to 8 only', () => {
		assert.equal(validateCredentials({ ...good, parallelSessions: 4 }).parallelSessions, 4);
		assert.equal(validateCredentials({ ...good, parallelSessions: '8' }).parallelSessions, 8);
		for (const parallelSessions of [0, 9, 2.5, -1, 'many']) {
			assert.throws(() => validateCredentials({ ...good, parallelSessions }), SmbError, String(parallelSessions));
		}
	});

	it('parses the base path and optional fields', () => {
		const c = validateCredentials({ ...good, basePath: '/n8n\\exports/', domain: 'CORP', port: '4450', timeout: 30 });
		assert.deepEqual(c.baseSegments, ['n8n', 'exports']);
		assert.equal(c.domain, 'CORP');
		assert.equal(c.port, 4450);
		assert.equal(c.timeoutMs, 30_000);
	});

	it('rejects values that could alter the smbclient invocation', () => {
		const bad: Array<Record<string, unknown>> = [
			{ host: '' },
			{ host: '-evil' + ' --option=x' },
			{ host: 'a b' },
			{ share: 'a/b' },
			{ share: '' },
			{ share: 'x;y' },
			{ username: '' },
			{ username: 'user%password' },
			{ domain: 'CORP; rm' },
			{ port: 0 },
			{ port: 70000 },
			{ port: 'abc' },
			{ minProtocol: 'NT1' },
			{ timeout: 0 },
			{ basePath: '../x' },
			{ basePath: 'a;b' },
		];
		for (const override of bad) {
			assert.throws(() => validateCredentials({ ...good, ...override }), SmbError, JSON.stringify(override));
		}
	});
});
