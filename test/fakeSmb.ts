/**
 * In-memory stand-in for smbclient. It interprets the command strings the node
 * builds and prints output in smbclient's format, so the operation logic can be
 * tested without a server. It encodes MY understanding of smbclient's output,
 * so it validates internal consistency, not Samba compatibility.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

import type { SmbCredentials, SmbResult, SmbRunner } from '../nodes/Smb/smbClient';

interface FakeNode {
	name: string;
	dir: boolean;
	data: Buffer;
	mtime: Date;
}

export interface FakeOptions {
	/** smbclient versions differ on whether the first recursive listing prints a header. */
	headerForFirstDir?: boolean;
	/** Simulate an old smbclient without scopy. */
	scopyUnsupported?: boolean;
	/** Simulate a server that rejects scopy at the protocol level. */
	scopyServerRefuses?: boolean;
	/** Simulate smbclient versions where `ls dirname` lists the directory contents. */
	expandBareDirs?: boolean;
}

const key = (segs: string[]): string => segs.map((s) => s.toLowerCase()).join('\\');
const split = (p: string): string[] => p.split('\\').filter((s) => s.length > 0);
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number): string => String(n).padStart(2, '0');

function fmtDate(d: Date): string {
	return `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`;
}

export class FakeSmb {
	readonly nodes = new Map<string, FakeNode>();
	/** Every smbclient session (list of commands) that was run. */
	readonly sessions: string[][] = [];
	readonly options: FakeOptions;

	constructor(options: FakeOptions = {}) {
		this.options = options;
	}

	static readonly MTIME = new Date(2024, 0, 15, 9, 30, 5);

	addDir(path: string): void {
		const segs = split(path.replace(/\//g, '\\'));
		for (let i = 1; i <= segs.length; i++) {
			const k = key(segs.slice(0, i));
			if (!this.nodes.has(k)) {
				this.nodes.set(k, { name: segs[i - 1], dir: true, data: Buffer.alloc(0), mtime: FakeSmb.MTIME });
			}
		}
	}

	addFile(path: string, content: string | Buffer): void {
		const segs = split(path.replace(/\//g, '\\'));
		if (segs.length > 1) this.addDir(segs.slice(0, -1).join('\\'));
		this.nodes.set(key(segs), {
			name: segs[segs.length - 1],
			dir: false,
			data: Buffer.from(content),
			mtime: FakeSmb.MTIME,
		});
	}

	read(path: string): string | null {
		const n = this.nodes.get(key(split(path.replace(/\//g, '\\'))));
		return n && !n.dir ? n.data.toString('utf8') : null;
	}

	has(path: string): boolean {
		return this.nodes.has(key(split(path.replace(/\//g, '\\'))));
	}

	paths(): string[] {
		return [...this.nodes.keys()].sort();
	}

	private children(parent: string[]): FakeNode[] {
		const out: FakeNode[] = [];
		for (const [k, n] of this.nodes) {
			const segs = k.split('\\');
			if (segs.length === parent.length + 1 && key(parent) === segs.slice(0, -1).join('\\')) out.push(n);
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	private fmtEntry(n: { name: string; dir: boolean; data: Buffer; mtime: Date }, nameOverride?: string): string {
		const name = nameOverride ?? n.name;
		return `  ${name.padEnd(30)}   ${n.dir ? 'D' : 'A'}   ${String(n.dir ? 0 : n.data.length).padStart(8)}  ${fmtDate(n.mtime)}`;
	}

	private ls(mask: string, recursive: boolean): string {
		const segs = split(mask);
		const last = segs[segs.length - 1];
		const lines: string[] = [];
		const listDir = (dir: string[], header: boolean): void => {
			if (header) lines.push(`\\${dir.join('\\')}`);
			lines.push(this.fmtEntry({ name: '.', dir: true, data: Buffer.alloc(0), mtime: FakeSmb.MTIME }));
			lines.push(this.fmtEntry({ name: '..', dir: true, data: Buffer.alloc(0), mtime: FakeSmb.MTIME }));
			const kids = this.children(dir);
			for (const k of kids) lines.push(this.fmtEntry(k));
			lines.push('');
			if (recursive) {
				for (const k of kids.filter((x) => x.dir)) listDir([...dir, k.name], true);
			}
		};

		if (last === '*') {
			const dir = segs.slice(0, -1);
			if (dir.length > 0 && !this.nodes.get(key(dir))?.dir) return `NT_STATUS_NO_SUCH_FILE listing \\${segs.join('\\')}\n`;
			listDir(dir, !!this.options.headerForFirstDir && recursive);
			lines.push('\t\t100000 blocks of size 4096. 50000 blocks available');
			return lines.join('\n') + '\n';
		}
		const node = this.nodes.get(key(segs));
		if (!node) return `NT_STATUS_NO_SUCH_FILE listing \\${segs.join('\\')}\n`;
		if (node.dir && this.options.expandBareDirs) {
			listDir(segs, false);
			return lines.join('\n') + '\n';
		}
		return `${this.fmtEntry(node)}\n\n\t\t100000 blocks of size 4096. 50000 blocks available\n`;
	}

	readonly runner: SmbRunner = async (_cred: SmbCredentials, commands: string[]): Promise<SmbResult> => {
		this.sessions.push(commands);
		let recursive = false;
		let out = '';
		for (const cmd of commands) {
			if (cmd.includes(';')) throw new Error(`fake: command contains ';' -> ${cmd}`);
			const m = /^(\w+)((?:\s+"[^"]*")*)\s*(.*)$/.exec(cmd);
			if (!m) throw new Error(`fake: cannot parse command ${cmd}`);
			const verb = m[1];
			const args = [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
			if (verb === 'recurse') {
				recursive = m[3].trim().toUpperCase() === 'ON';
				continue;
			}
			out += this.exec(verb, args, recursive);
		}
		return { output: out, exitCode: 0 };
	};

	private exec(verb: string, args: string[], recursive: boolean): string {
		const p = args[0] ? split(args[0]) : [];
		const node = this.nodes.get(key(p));
		const parentOk = p.length <= 1 || this.nodes.get(key(p.slice(0, -1)))?.dir === true;
		const shown = `\\${p.join('\\')}`;

		switch (verb) {
			case 'pwd':
				return 'Current directory is \\\\fs.test\\private\\\n';
			case 'ls':
				return this.ls(args[0], recursive);
			case 'allinfo':
				if (!node) return `NT_STATUS_OBJECT_NAME_NOT_FOUND getting pathinfo for ${shown}\n`;
				return `altname: ${node.name.toUpperCase()}\ncreate_time:    ${fmtDate(node.mtime)}\nattributes: ${node.dir ? 'D' : 'A'} (20)\nstream: [::$DATA], ${node.data.length} bytes\n`;
			case 'mkdir':
				if (node) return `NT_STATUS_OBJECT_NAME_COLLISION making remote directory ${shown}\n`;
				if (!parentOk) return `NT_STATUS_OBJECT_PATH_NOT_FOUND making remote directory ${shown}\n`;
				this.nodes.set(key(p), { name: p[p.length - 1], dir: true, data: Buffer.alloc(0), mtime: new Date() });
				return '';
			case 'rmdir':
				if (!node || !node.dir) return `NT_STATUS_OBJECT_NAME_NOT_FOUND removing remote directory ${shown}\n`;
				if (this.children(p).length > 0) return `NT_STATUS_DIRECTORY_NOT_EMPTY removing remote directory ${shown}\n`;
				this.nodes.delete(key(p));
				return '';
			case 'del':
				if (!node) return `NT_STATUS_NO_SUCH_FILE deleting remote file ${shown}\n`;
				if (node.dir) return `NT_STATUS_FILE_IS_A_DIRECTORY deleting remote file ${shown}\n`;
				this.nodes.delete(key(p));
				return '';
			case 'get': {
				if (!node || node.dir) return `NT_STATUS_OBJECT_NAME_NOT_FOUND opening remote file ${shown}\n`;
				writeFileSync(args[1], node.data);
				return `getting file ${shown} of size ${node.data.length} as ${args[1]} (1.0 KiloBytes/sec) (average 1.0 KiloBytes/sec)\n`;
			}
			case 'put': {
				const dst = split(args[1]);
				if (!existsSync(args[0])) return `Error opening local file ${args[0]}\n`;
				if (dst.length > 1 && this.nodes.get(key(dst.slice(0, -1)))?.dir !== true) {
					return `NT_STATUS_OBJECT_PATH_NOT_FOUND opening remote file \\${dst.join('\\')}\n`;
				}
				if (this.nodes.get(key(dst))?.dir) return `NT_STATUS_ACCESS_DENIED opening remote file \\${dst.join('\\')}\n`;
				const data = readFileSync(args[0]);
				this.nodes.set(key(dst), { name: dst[dst.length - 1], dir: false, data, mtime: new Date() });
				return `putting file ${args[0]} as \\${dst.join('\\')} (1.0 kb/s) (average 1.0 kb/s)\n`;
			}
			case 'rename': {
				const dst = split(args[1]);
				if (!node) return `NT_STATUS_OBJECT_NAME_NOT_FOUND renaming files ${shown} -> \\${dst.join('\\')}\n`;
				const existing = this.nodes.get(key(dst));
				if (existing && key(dst) !== key(p)) return `NT_STATUS_OBJECT_NAME_COLLISION renaming files ${shown} -> \\${dst.join('\\')}\n`;
				if (dst.length > 1 && this.nodes.get(key(dst.slice(0, -1)))?.dir !== true) {
					return `NT_STATUS_OBJECT_PATH_NOT_FOUND renaming files ${shown} -> \\${dst.join('\\')}\n`;
				}
				const moved: [string, FakeNode][] = [];
				for (const [k, n] of this.nodes) {
					if (k === key(p) || k.startsWith(`${key(p)}\\`)) moved.push([k, n]);
				}
				for (const [k] of moved) this.nodes.delete(k);
				for (const [k, n] of moved) {
					const rest = k === key(p) ? '' : k.slice(key(p).length);
					const nk = key(dst) + rest;
					this.nodes.set(nk, k === key(p) ? { ...n, name: dst[dst.length - 1] } : n);
				}
				return '';
			}
			case 'scopy': {
				if (this.options.scopyUnsupported) return 'scopy: command not found\n';
				if (this.options.scopyServerRefuses) return `NT_STATUS_INVALID_DEVICE_REQUEST scopy ${shown}\n`;
				const dst = split(args[1]);
				if (!node || node.dir) return `NT_STATUS_OBJECT_NAME_NOT_FOUND opening remote file ${shown}\n`;
				if (dst.length > 1 && this.nodes.get(key(dst.slice(0, -1)))?.dir !== true) {
					return `NT_STATUS_OBJECT_PATH_NOT_FOUND opening remote file \\${dst.join('\\')}\n`;
				}
				// Real Samba: scopy never replaces an existing file.
				if (this.nodes.has(key(dst))) return `Failed to create file \\${dst.join('\\')}. NT_STATUS_OBJECT_NAME_COLLISION\n`;
				this.nodes.set(key(dst), { name: dst[dst.length - 1], dir: false, data: Buffer.from(node.data), mtime: new Date() });
				return 'Server side copy of file succeeded\n';
			}
			default:
				return `${verb}: command not found\n`;
		}
	}
}

export function testCredentials(overrides: Partial<SmbCredentials> = {}): SmbCredentials {
	return {
		host: 'fs.test',
		port: 445,
		share: 'private',
		domain: '',
		username: 'svc',
		password: 'hunter2-secret',
		baseSegments: [],
		minProtocol: 'SMB2',
		requireEncryption: false,
		timeoutMs: 5000,
		parallelSessions: 1,
		...overrides,
	};
}
