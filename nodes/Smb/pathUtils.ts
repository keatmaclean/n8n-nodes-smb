/**
 * Path handling and smbclient command construction.
 *
 * This file is the injection boundary. smbclient's `-c` string is parsed by
 * smbclient itself (NOT a shell): it splits on `;`, honours double quotes, and
 * treats `*` / `?` as masks for ls/del/get. So every user-supplied path is
 * validated here, and commands are only ever built through `buildCommand`.
 */

export class SmbPathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SmbPathError';
	}
}

// Control characters, plus characters that are illegal in SMB names, act as
// wildcards, or would break smbclient's own command parser (`;` and `"`).
// `:` is rejected to block NTFS alternate data streams (file.txt:stream).
// eslint-disable-next-line no-control-regex
const FORBIDDEN_IN_SEGMENT = /[\u0000-\u001f"*?<>|;:]/;

/**
 * Split a user-supplied path into validated segments. Accepts `/` or `\`,
 * ignores empty and `.` segments, and rejects `..` so a path can never climb
 * out of the credential's base path.
 */
export function splitPath(input: unknown, label = 'Path'): string[] {
	if (typeof input !== 'string') {
		throw new SmbPathError(`${label} must be text`);
	}
	const segments: string[] = [];
	for (const raw of input.replace(/\\/g, '/').split('/')) {
		if (raw === '' || raw === '.') continue;
		if (raw === '..') {
			throw new SmbPathError(`${label} must not contain ".." segments`);
		}
		if (FORBIDDEN_IN_SEGMENT.test(raw)) {
			throw new SmbPathError(
				`${label} contains an unsupported character. Control characters and " * ? < > | ; : are not allowed`,
			);
		}
		segments.push(raw);
	}
	return segments;
}

/** `['a','b']` -> `a\b` (the form smbclient expects, relative to the share root). */
export function joinSmb(segments: readonly string[]): string {
	return segments.join('\\');
}

/** `['a','b']` -> `a/b` (the form shown to users in node output). */
export function joinDisplay(segments: readonly string[]): string {
	return segments.join('/');
}

export function samePath(a: readonly string[], b: readonly string[], caseSensitive = false): boolean {
	if (a.length !== b.length) return false;
	return a.every((seg, i) => (caseSensitive ? seg === b[i] : seg.toLowerCase() === b[i].toLowerCase()));
}

/** True when `path` equals `prefix` or lives underneath it (SMB is case-insensitive). */
export function startsWithPath(path: readonly string[], prefix: readonly string[]): boolean {
	if (path.length < prefix.length) return false;
	return samePath(path.slice(0, prefix.length), prefix);
}

export type SmbVerb = 'allinfo' | 'del' | 'get' | 'ls' | 'mkdir' | 'put' | 'rename' | 'rmdir' | 'scopy';

const ALLOWED_VERBS: ReadonlySet<string> = new Set([
	'allinfo',
	'del',
	'get',
	'ls',
	'mkdir',
	'put',
	'rename',
	'rmdir',
	'scopy',
]);

/** Commands without arguments that we send verbatim. */
export const RECURSE_ON = 'recurse ON';
/** Prints "Current directory is \\host\share\..."; used as a separator between batched commands. */
export const PWD = 'pwd';

// eslint-disable-next-line no-control-regex
const UNQUOTABLE = /[\u0000-\u001f";]/;

export function quoteArg(arg: string): string {
	if (arg.length === 0) {
		throw new SmbPathError('Empty argument cannot be passed to smbclient');
	}
	if (UNQUOTABLE.test(arg)) {
		throw new SmbPathError('Argument contains a character that cannot be passed to smbclient');
	}
	return `"${arg}"`;
}

/** The only way commands are built: fixed verb allowlist, every argument quoted and checked. */
export function buildCommand(verb: SmbVerb, ...args: string[]): string {
	if (!ALLOWED_VERBS.has(verb)) {
		throw new SmbPathError(`Unsupported smbclient command: ${verb}`);
	}
	return [verb, ...args.map(quoteArg)].join(' ');
}

/**
 * Convert a glob (`*`, `?`, `**`) to a RegExp. When matching a full path,
 * a single `*` stops at `/` and `**` crosses directories; when matching a
 * bare name, `*` matches anything.
 */
export function globToRegExp(glob: string, matchPath: boolean, flags = 'i'): RegExp {
	let re = '';
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === '*') {
			if (glob[i + 1] === '*') {
				re += '.*';
				i++;
			} else {
				re += matchPath ? '[^/]*' : '.*';
			}
		} else if (c === '?') {
			re += matchPath ? '[^/]' : '.';
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	return new RegExp(`^${re}$`, flags);
}
