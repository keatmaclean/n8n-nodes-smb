/**
 * The only file that spawns a process.
 *
 * - `execFile`, never `exec`: no shell is involved.
 * - The password goes to the child via the PASSWD environment variable, never on
 *   the command line (argv is visible to every user via `ps`). The user NAME is
 *   passed as --user=<name>: it is not a secret, and without it smbclient treats a
 *   failed login as "retry as anonymous guest", so a wrong password could still
 *   get into any share that allows guests.
 * - Errors are mapped to short generic messages. smbclient's raw output is
 *   never surfaced (it can contain host and path details).
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hasCommandNotFound, listStatuses } from './parse';
import { splitPath } from './pathUtils';

export type SmbErrorCode =
	| 'ACCESS_DENIED'
	| 'AUTH'
	| 'BUSY'
	| 'CONNECTION'
	| 'EXISTS'
	| 'INVALID'
	| 'MISSING_BINARY'
	| 'NOT_EMPTY'
	| 'NOT_FOUND'
	| 'OTHER'
	| 'SHARE'
	| 'TIMEOUT'
	| 'UNSUPPORTED';

export class SmbError extends Error {
	readonly code: SmbErrorCode;
	readonly status?: string;
	/** Extra diagnostics, only shown when N8N_SMB_DEBUG=true. Never contains the password. */
	detail?: string;

	constructor(message: string, code: SmbErrorCode, status?: string) {
		super(message);
		this.name = 'SmbError';
		this.code = code;
		this.status = status;
	}
}

export interface SmbCredentials {
	host: string;
	port: number;
	share: string;
	domain: string;
	username: string;
	password: string;
	/** Validated segments of the base path every operation is confined to. */
	baseSegments: string[];
	minProtocol: string;
	requireEncryption: boolean;
	timeoutMs: number;
	/** How many smbclient sessions batched operations (List over many items) may run at once. */
	parallelSessions: number;
}

export const MAX_PARALLEL_SESSIONS = 8;

export interface SmbResult {
	/** stdout and stderr combined. */
	output: string;
	exitCode: number;
}

export type SmbRunner = (cred: SmbCredentials, commands: string[]) => Promise<SmbResult>;

const HOST_RE = /^[A-Za-z0-9._:-]+$/;
// eslint-disable-next-line no-control-regex
const SHARE_RE = /^[^\\/:*?"<>|;\u0000-\u001f]+$/;
const DOMAIN_RE = /^[A-Za-z0-9._-]*$/;
// `%` would make smbclient split "user%password" out of the USER variable.
// eslint-disable-next-line no-control-regex
const USER_RE = /^[^%\u0000-\u001f]+$/;
const PROTOCOLS = ['SMB2', 'SMB3', 'SMB3_11'];

export function validateCredentials(raw: Record<string, unknown>): SmbCredentials {
	const str = (key: string): string => (typeof raw[key] === 'string' ? (raw[key] as string) : '');
	const bad = (msg: string): never => {
		throw new SmbError(`Invalid SMB credential: ${msg}`, 'INVALID');
	};

	const host = str('host').trim();
	if (!HOST_RE.test(host)) bad('host must be a hostname or IP address');

	const share = str('share').trim();
	if (!SHARE_RE.test(share)) bad('share name is missing or contains unsupported characters');

	const domain = str('domain').trim();
	if (!DOMAIN_RE.test(domain)) bad('domain contains unsupported characters');

	const username = str('username');
	if (!USER_RE.test(username)) bad('username is missing or contains "%" or control characters');

	const password = str('password');

	const portNum = raw.port === undefined || raw.port === '' ? 445 : Number(raw.port);
	if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) bad('port must be 1-65535');

	const minProtocol = str('minProtocol') || 'SMB2';
	if (!PROTOCOLS.includes(minProtocol)) bad('unsupported minimum protocol');

	const timeoutSec = raw.timeout === undefined || raw.timeout === '' ? 120 : Number(raw.timeout);
	if (!Number.isFinite(timeoutSec) || timeoutSec < 1) bad('timeout must be a positive number of seconds');

	const parallelSessions =
		raw.parallelSessions === undefined || raw.parallelSessions === '' ? 1 : Number(raw.parallelSessions);
	if (!Number.isInteger(parallelSessions) || parallelSessions < 1 || parallelSessions > MAX_PARALLEL_SESSIONS) {
		bad(`parallel sessions must be a whole number from 1 to ${MAX_PARALLEL_SESSIONS}`);
	}

	let baseSegments: string[];
	try {
		baseSegments = splitPath(str('basePath'), 'Base path');
	} catch (e) {
		return bad((e as Error).message);
	}

	return {
		host,
		port: portNum,
		share,
		domain,
		username,
		password,
		baseSegments,
		minProtocol,
		requireEncryption: raw.requireEncryption === true,
		timeoutMs: Math.round(timeoutSec * 1000),
		parallelSessions,
	};
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

const NOT_FOUND_STATUSES: ReadonlySet<string> = new Set([
	'NT_STATUS_OBJECT_NAME_NOT_FOUND',
	'NT_STATUS_NO_SUCH_FILE',
	'NT_STATUS_OBJECT_PATH_NOT_FOUND',
	'NT_STATUS_NOT_FOUND',
]);

export function isNotFound(statuses: readonly string[]): boolean {
	return statuses.some((s) => NOT_FOUND_STATUSES.has(s));
}

const STATUS_MAP: Record<string, [SmbErrorCode, string]> = {
	NT_STATUS_OBJECT_NAME_NOT_FOUND: ['NOT_FOUND', 'File or directory not found'],
	NT_STATUS_NO_SUCH_FILE: ['NOT_FOUND', 'File or directory not found'],
	NT_STATUS_OBJECT_PATH_NOT_FOUND: ['NOT_FOUND', 'Path not found'],
	NT_STATUS_NOT_FOUND: ['NOT_FOUND', 'File or directory not found'],
	NT_STATUS_OBJECT_NAME_COLLISION: ['EXISTS', 'A file or directory with that name already exists'],
	NT_STATUS_ACCESS_DENIED: ['ACCESS_DENIED', 'Access denied'],
	NT_STATUS_NETWORK_ACCESS_DENIED: ['ACCESS_DENIED', 'Access denied'],
	NT_STATUS_CANNOT_DELETE: ['ACCESS_DENIED', 'Cannot delete (the item is read-only or protected)'],
	NT_STATUS_LOGON_FAILURE: ['AUTH', 'Authentication failed (check username, password and domain)'],
	NT_STATUS_WRONG_PASSWORD: ['AUTH', 'Authentication failed (check username, password and domain)'],
	NT_STATUS_PASSWORD_EXPIRED: ['AUTH', 'Password has expired'],
	NT_STATUS_PASSWORD_MUST_CHANGE: ['AUTH', 'Password must be changed'],
	NT_STATUS_ACCOUNT_DISABLED: ['AUTH', 'Account is disabled'],
	NT_STATUS_ACCOUNT_LOCKED_OUT: ['AUTH', 'Account is locked out'],
	NT_STATUS_ACCOUNT_RESTRICTION: ['AUTH', 'Account restriction prevents sign-in'],
	NT_STATUS_BAD_NETWORK_NAME: ['SHARE', 'Share not found on the server'],
	NT_STATUS_CONNECTION_REFUSED: ['CONNECTION', 'Connection refused by the server'],
	NT_STATUS_HOST_UNREACHABLE: ['CONNECTION', 'Server is unreachable'],
	NT_STATUS_NETWORK_UNREACHABLE: ['CONNECTION', 'Server is unreachable'],
	NT_STATUS_IO_TIMEOUT: ['CONNECTION', 'Connection to the server timed out'],
	NT_STATUS_CONNECTION_DISCONNECTED: ['CONNECTION', 'Connection to the server was lost'],
	NT_STATUS_CONNECTION_RESET: ['CONNECTION', 'Connection to the server was reset'],
	NT_STATUS_RESOURCE_NAME_NOT_FOUND: ['CONNECTION', 'Could not resolve the server name'],
	NT_STATUS_DIRECTORY_NOT_EMPTY: ['NOT_EMPTY', 'Directory is not empty (enable Recursive to delete its contents)'],
	NT_STATUS_SHARING_VIOLATION: ['BUSY', 'The file is in use by another process'],
	NT_STATUS_FILE_LOCK_CONFLICT: ['BUSY', 'The file is locked'],
	NT_STATUS_LOCK_NOT_GRANTED: ['BUSY', 'The file is locked'],
	NT_STATUS_NOT_A_DIRECTORY: ['INVALID', 'Path is not a directory'],
	NT_STATUS_FILE_IS_A_DIRECTORY: ['INVALID', 'Path is a directory, not a file'],
	NT_STATUS_OBJECT_NAME_INVALID: ['INVALID', 'The name is not valid on this server'],
	NT_STATUS_OBJECT_PATH_SYNTAX_BAD: ['INVALID', 'The path is not valid on this server'],
	NT_STATUS_INVALID_PARAMETER: ['INVALID', 'The server rejected the request as invalid'],
	NT_STATUS_NOT_SUPPORTED: ['UNSUPPORTED', 'Operation not supported by the server'],
	NT_STATUS_INVALID_DEVICE_REQUEST: ['UNSUPPORTED', 'Operation not supported by the server'],
	NT_STATUS_NOT_IMPLEMENTED: ['UNSUPPORTED', 'Operation not supported by the server'],
	NT_STATUS_DISK_FULL: ['OTHER', 'The share is out of space'],
	NT_STATUS_QUOTA_EXCEEDED: ['OTHER', 'Quota exceeded'],
};

export function errorFromStatus(status: string): SmbError {
	const hit = STATUS_MAP[status];
	if (hit) return new SmbError(hit[1], hit[0], status);
	return new SmbError(`SMB operation failed (${status})`, 'OTHER', status);
}

/** Throw for the first NT_STATUS in `output` that is not in `allow`. */
export function assertNoErrors(output: string, allow: readonly string[] = []): void {
	const bad = listStatuses(output).filter((s) => !allow.includes(s));
	if (bad.length > 0) throw errorFromStatus(bad[0]);
}

// ---------------------------------------------------------------------------
// Process execution
// ---------------------------------------------------------------------------

const CONNECT_FAILURE_RE =
	/(session setup failed|tree connect failed|protocol negotiation failed|Connection to \S+ failed|do_connect:)/i;

function redact(text: string, secret: string): string {
	return secret ? text.split(secret).join('***') : text;
}

function buildArgs(cred: SmbCredentials, commands: string[]): string[] {
	const args = [
		`//${cred.host}/${cred.share}`,
		`--option=client min protocol=${cred.minProtocol}`,
		'-p',
		String(cred.port),
		'-c',
		commands.join('; '),
	];
	if (cred.domain) args.push('-W', cred.domain);
	if (cred.password === '') {
		// Guest / anonymous share: the name comes from $USER and no password is sent.
		args.push('-N');
	} else {
		// Naming the user explicitly stops smbclient from falling back to an anonymous guest
		// session when the password is wrong. The password itself still comes from $PASSWD.
		args.push(`--user=${cred.username}`);
	}
	// `-e` was removed from current smbclient releases; this option is what enforces encryption.
	if (cred.requireEncryption) args.push('--option=client smb encrypt=required');
	return args;
}

function buildEnv(cred: SmbCredentials): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of ['PATH', 'HOME', 'TMPDIR', 'TZ']) {
		const v = process.env[key];
		if (v !== undefined) env[key] = v;
	}
	env.LANG = process.env.LANG ?? 'C.UTF-8';
	env.USER = cred.username;
	if (cred.password !== '') env.PASSWD = cred.password;
	return env;
}

export const runSmb: SmbRunner = async (cred, commands) => {
	const args = buildArgs(cred, commands);
	const env = buildEnv(cred);

	const { stdout, stderr, error } = await new Promise<{
		stdout: string;
		stderr: string;
		error: (Error & { code?: number | string | null; killed?: boolean }) | null;
	}>((resolve) => {
		const child = execFile(
			'smbclient',
			args,
			{
				env,
				timeout: cred.timeoutMs,
				killSignal: 'SIGKILL',
				maxBuffer: 64 * 1024 * 1024,
				encoding: 'utf8',
				windowsHide: true,
			},
			(err, out, errOut) => resolve({ stdout: out, stderr: errOut, error: err }),
		);
		// Never let smbclient wait on a password prompt.
		child.stdin?.end();
	});

	const output = redact(`${stdout}\n${stderr}`, cred.password);

	if (error) {
		if (error.code === 'ENOENT') {
			throw new SmbError(
				'smbclient was not found. Install it in the n8n image (Alpine: samba-client, Debian: smbclient)',
				'MISSING_BINARY',
			);
		}
		if (error.killed) {
			throw new SmbError('smbclient timed out. Increase the timeout in the SMB credential', 'TIMEOUT');
		}
		if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
			throw new SmbError('smbclient produced more output than the node can handle', 'OTHER');
		}
	}

	const exitCode = typeof error?.code === 'number' ? error.code : 0;
	const statuses = listStatuses(output);

	if (/Encryption required and server doesn't support/i.test(output)) {
		const err = new SmbError(
			'The server does not support SMB encryption, but Require Encryption is turned on in the credential',
			'UNSUPPORTED',
		);
		err.detail = redact(output.trim().slice(0, 300), cred.password);
		throw err;
	}

	if (CONNECT_FAILURE_RE.test(output)) {
		let err =
			statuses.length > 0
				? errorFromStatus(statuses[0])
				: new SmbError('Could not connect to the SMB server', 'CONNECTION');
		// An unresolvable host name only yields the unhelpful NT_STATUS_UNSUCCESSFUL.
		if (err.code === 'OTHER' && /Connection to \S+ failed/i.test(output)) {
			err = new SmbError(
				'Could not connect to the SMB server (check the host name, port and network)',
				'CONNECTION',
				err.status,
			);
		}
		err.detail = redact(output.trim().slice(0, 300), cred.password);
		throw err;
	}

	if (exitCode !== 0 && statuses.length === 0 && !hasCommandNotFound(output, 'scopy')) {
		const err = new SmbError(`smbclient failed (exit code ${exitCode})`, 'OTHER');
		err.detail = output.trim().slice(0, 300);
		throw err;
	}

	return { output, exitCode };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Per-execution scratch directory (mode 0700), always removed afterwards. */
export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), 'n8n-smb-'));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Run `fn` over `items` with at most `limit` in flight at once. Results keep the input order. */
export async function mapPool<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	let failure: unknown;
	let failed = false;
	const worker = async (): Promise<void> => {
		while (!failed && next < items.length) {
			const i = next++;
			try {
				results[i] = await fn(items[i], i);
			} catch (e) {
				if (!failed) {
					failed = true;
					failure = e;
				}
				return;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	if (failed) throw failure;
	return results;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}
