/**
 * File operations on one SMB share, built on smbclient commands.
 * All paths in this class are segment arrays measured from the share root
 * (the credential's base path is already prepended by `resolve`).
 */
import { rm, stat as fsStat } from 'node:fs/promises';
import { join } from 'node:path';

import { hasCommandNotFound, listStatuses, parseAllInfo, parseLs } from './parse';
import type { ParsedEntry } from './parse';
import {
	buildCommand,
	joinDisplay,
	joinSmb,
	PWD,
	RECURSE_ON,
	samePath,
	SmbPathError,
	splitPath,
	startsWithPath,
} from './pathUtils';
import { SmbError, assertNoErrors, chunk, isNotFound, mapPool, runSmb, withTempDir } from './smbClient';
import type { SmbCredentials, SmbRunner } from './smbClient';

export interface EntryInfo {
	path: string[];
	name: string;
	isDirectory: boolean;
	size: number;
	attributes: string;
	modified: Date | null;
}

export type CopyMethod = 'auto' | 'transfer';

const COLLISION = 'NT_STATUS_OBJECT_NAME_COLLISION';
const SCOPY_FALLBACK_STATUSES: ReadonlySet<string> = new Set([
	'NT_STATUS_NOT_SUPPORTED',
	'NT_STATUS_INVALID_DEVICE_REQUEST',
	'NT_STATUS_NOT_IMPLEMENTED',
	'NT_STATUS_INVALID_PARAMETER',
]);
const BATCH_SIZE = 100;
/**
 * Most directories listed in one smbclient session. Kept modest so a slow server cannot push one
 * session past the command timeout, which would lose every result in that batch.
 */
const LIST_BATCH = 50;
const CWD_MARKER_RE = /^Current directory is /;

/** Split output at each `pwd` marker line; returns one text block per marker. */
function splitByMarker(output: string): string[] {
	const blocks: string[][] = [];
	for (const line of output.split(/\r?\n/)) {
		if (CWD_MARKER_RE.test(line)) {
			blocks.push([]);
		} else if (blocks.length > 0) {
			blocks[blocks.length - 1].push(line);
		}
	}
	return blocks.map((b) => b.join('\n'));
}

function toInfo(e: ParsedEntry): EntryInfo {
	return {
		path: [...e.parent, e.name],
		name: e.name,
		isDirectory: e.isDirectory,
		size: e.size,
		attributes: e.attributes,
		modified: e.modified,
	};
}

export class SmbShare {
	readonly cred: SmbCredentials;
	private readonly runner: SmbRunner;

	constructor(cred: SmbCredentials, runner: SmbRunner = runSmb) {
		this.cred = cred;
		this.runner = runner;
	}

	// -- path helpers -------------------------------------------------------

	/** Validate a user path and prepend the base path. Empty paths are rejected unless allowed. */
	resolve(userPath: unknown, options: { allowEmpty?: boolean; label?: string } = {}): string[] {
		const label = options.label ?? 'Path';
		const rel = splitPath(userPath, label);
		if (rel.length === 0 && !options.allowEmpty) {
			throw new SmbPathError(`${label} must not be empty`);
		}
		return [...this.cred.baseSegments, ...rel];
	}

	/** Path relative to the base path, as shown in node output. */
	display(full: readonly string[]): string {
		return joinDisplay(full.slice(this.cred.baseSegments.length));
	}

	private async exec(commands: string[]): Promise<string> {
		const { output } = await this.runner(this.cred, commands);
		return output;
	}

	// -- queries --------------------------------------------------------------

	async list(dir: string[], recursive: boolean): Promise<EntryInfo[]> {
		const commands: string[] = [];
		if (recursive) commands.push(RECURSE_ON);
		commands.push(buildCommand('ls', joinSmb([...dir, '*'])));
		const out = await this.exec(commands);
		if (isNotFound(listStatuses(out))) throw new SmbError('Directory not found', 'NOT_FOUND');
		assertNoErrors(out);
		return parseLs(out, dir).map(toInfo);
	}

	/**
	 * List many directories using as few smbclient sessions as possible. Every smbclient
	 * process pays for connect + negotiate + login, which dominates when listing hundreds of
	 * small directories one at a time. Results are in the same order as `dirs`; a directory
	 * that fails (e.g. not found) yields an SmbError in its slot instead of failing the batch.
	 */
	async listMany(dirs: string[][], recursive: boolean): Promise<Array<EntryInfo[] | SmbError>> {
		if (dirs.length === 0) return [];
		const parallel = this.cred.parallelSessions;
		// Spread the directories over the allowed number of sessions, but never more than
		// LIST_BATCH per session.
		const size = Math.max(1, Math.min(LIST_BATCH, Math.ceil(dirs.length / parallel)));
		const groups = chunk(dirs, size);

		const perGroup = await mapPool(groups, parallel, async (group) => {
			const results: Array<EntryInfo[] | SmbError> = [];
			const commands: string[] = [];
			if (recursive) commands.push(RECURSE_ON);
			// `pwd` prints one marker line per directory, so the output can be split reliably
			// even when a directory is missing or empty.
			for (const dir of group) commands.push(PWD, buildCommand('ls', joinSmb([...dir, '*'])));
			const segments = splitByMarker(await this.exec(commands));

			if (segments.length === group.length) {
				group.forEach((dir, i) => {
					try {
						const out = segments[i];
						if (isNotFound(listStatuses(out))) throw new SmbError('Directory not found', 'NOT_FOUND');
						assertNoErrors(out);
						results.push(parseLs(out, dir).map(toInfo));
					} catch (e) {
						if (!(e instanceof SmbError)) throw e;
						results.push(e);
					}
				});
				return results;
			}

			// Output did not split cleanly (e.g. the session died part-way): do it the slow, safe way.
			for (const dir of group) {
				try {
					results.push(await this.list(dir, recursive));
				} catch (e) {
					if (!(e instanceof SmbError)) throw e;
					results.push(e);
				}
			}
			return results;
		});
		return perGroup.flat();
	}

	/** Returns null when the path does not exist. */
	async stat(path: string[]): Promise<EntryInfo | null> {
		if (path.length === 0) {
			assertNoErrors(await this.exec([buildCommand('ls', '*')]));
			return { path: [], name: '', isDirectory: true, size: 0, attributes: 'D', modified: null };
		}
		const parent = path.slice(0, -1);
		const name = path[path.length - 1];

		const out = await this.exec([buildCommand('ls', joinSmb(path))]);
		if (isNotFound(listStatuses(out))) return null;
		assertNoErrors(out);
		const hit = parseLs(out, parent).find((e) => e.name.toLowerCase() === name.toLowerCase());
		if (hit) return toInfo(hit);

		// Some smbclient versions expand a bare directory name to its contents.
		const probe = await this.exec([buildCommand('ls', joinSmb([...path, '*']))]);
		if (isNotFound(listStatuses(probe))) return null;
		assertNoErrors(probe);
		const dot = parseLs(probe, path, { includeDots: true }).find((e) => e.name === '.');
		return { path, name, isDirectory: true, size: 0, attributes: 'D', modified: dot?.modified ?? null };
	}

	/** Raw `allinfo` fields, or null if the server/smbclient cannot provide them. */
	async allInfo(path: string[]): Promise<Record<string, string> | null> {
		const out = await this.exec([buildCommand('allinfo', joinSmb(path))]);
		if (listStatuses(out).length > 0) return null;
		return parseAllInfo(out);
	}

	// -- directories ----------------------------------------------------------

	/** `mkdir -p`. Never tries to create the base path itself. Existing directories are fine. */
	async mkdirs(path: string[], parents = true): Promise<void> {
		const first = parents ? this.cred.baseSegments.length + 1 : path.length;
		const commands: string[] = [];
		for (let i = first; i <= path.length; i++) {
			if (i >= 1) commands.push(buildCommand('mkdir', joinSmb(path.slice(0, i))));
		}
		for (const batch of chunk(commands, BATCH_SIZE)) {
			assertNoErrors(await this.exec(batch), [COLLISION]);
		}
	}

	/** Returns true if the directory was created, false if it already existed. */
	async createDirectory(path: string[]): Promise<boolean> {
		const existing = await this.stat(path);
		if (existing) {
			if (existing.isDirectory) return false;
			throw new SmbError('A file with that name already exists', 'EXISTS');
		}
		await this.mkdirs(path);
		return true;
	}

	// -- files ----------------------------------------------------------------

	/** Download to a local path. The caller owns the temp directory. */
	async download(path: string[], localPath: string): Promise<void> {
		assertNoErrors(await this.exec([buildCommand('get', joinSmb(path), localPath)]));
		try {
			await fsStat(localPath);
		} catch {
			throw new SmbError('Download did not produce a file', 'OTHER');
		}
	}

	/**
	 * Download into a private temp dir, hand the local path to `fn`, then clean up.
	 * `maxBytes` of 0 disables the size check.
	 */
	async withDownloadedFile<T>(
		path: string[],
		maxBytes: number,
		fn: (localPath: string, entry: EntryInfo) => Promise<T>,
	): Promise<T> {
		const entry = await this.stat(path);
		if (!entry) throw new SmbError('File not found', 'NOT_FOUND');
		if (entry.isDirectory) throw new SmbError('Path is a directory, not a file', 'INVALID');
		if (maxBytes > 0 && entry.size > maxBytes) {
			throw new SmbError(
				`File is ${entry.size} bytes, which exceeds the configured limit of ${maxBytes} bytes`,
				'INVALID',
			);
		}
		return withTempDir(async (dir) => {
			const local = join(dir, 'download');
			await this.download(path, local);
			return fn(local, entry);
		});
	}

	async upload(
		localPath: string,
		path: string[],
		options: { overwrite: boolean; createParents: boolean },
	): Promise<void> {
		if (!options.overwrite) {
			const existing = await this.stat(path);
			if (existing) {
				throw new SmbError(
					existing.isDirectory
						? 'A directory with that name already exists'
						: 'File already exists (enable Overwrite to replace it)',
					'EXISTS',
				);
			}
		}
		const cmd = buildCommand('put', localPath, joinSmb(path));
		let out = await this.exec([cmd]);
		if (options.createParents && isNotFound(listStatuses(out))) {
			await this.mkdirs(path.slice(0, -1));
			out = await this.exec([cmd]);
		}
		assertNoErrors(out);
	}

	// -- remove / move / copy ---------------------------------------------------

	async remove(
		path: string[],
		options: { recursive: boolean; ignoreMissing: boolean },
	): Promise<{ removed: boolean; type: 'file' | 'directory' | null }> {
		const entry = await this.stat(path);
		if (!entry) {
			if (options.ignoreMissing) return { removed: false, type: null };
			throw new SmbError('File or directory not found', 'NOT_FOUND');
		}
		if (!entry.isDirectory) {
			assertNoErrors(await this.exec([buildCommand('del', joinSmb(path))]));
			return { removed: true, type: 'file' };
		}
		if (options.recursive) {
			await this.removeTree(path);
		} else {
			assertNoErrors(await this.exec([buildCommand('rmdir', joinSmb(path))]));
		}
		return { removed: true, type: 'directory' };
	}

	/** Files first, then directories deepest-first, then the root. Not atomic: a failure leaves a partial tree. */
	private async removeTree(dir: string[]): Promise<void> {
		const entries = await this.list(dir, true);
		const commands = [
			...entries.filter((e) => !e.isDirectory).map((e) => buildCommand('del', joinSmb(e.path))),
			...entries
				.filter((e) => e.isDirectory)
				.sort((a, b) => b.path.length - a.path.length)
				.map((e) => buildCommand('rmdir', joinSmb(e.path))),
			buildCommand('rmdir', joinSmb(dir)),
		];
		for (const batch of chunk(commands, BATCH_SIZE)) {
			assertNoErrors(await this.exec(batch));
		}
	}

	async move(
		src: string[],
		dst: string[],
		options: { overwrite: boolean; createParents: boolean },
	): Promise<{ type: 'file' | 'directory' }> {
		if (samePath(src, dst, true)) {
			throw new SmbError('Source and destination are the same', 'INVALID');
		}
		const source = await this.stat(src);
		if (!source) throw new SmbError('Source not found', 'NOT_FOUND');
		if (source.isDirectory && startsWithPath(dst, src) && !samePath(src, dst)) {
			throw new SmbError('Cannot move a directory into itself', 'INVALID');
		}

		const caseOnlyRename = samePath(src, dst);
		if (!caseOnlyRename) {
			const target = await this.stat(dst);
			if (target) {
				if (!options.overwrite) {
					throw new SmbError(
						'Destination already exists (enable Overwrite to replace a file)',
						'EXISTS',
					);
				}
				if (target.isDirectory || source.isDirectory) {
					throw new SmbError('Overwrite is only supported when both source and destination are files', 'EXISTS');
				}
				assertNoErrors(await this.exec([buildCommand('del', joinSmb(dst))]));
			} else if (options.createParents) {
				await this.mkdirs(dst.slice(0, -1));
			}
		}
		assertNoErrors(await this.exec([buildCommand('rename', joinSmb(src), joinSmb(dst))]));
		return { type: source.isDirectory ? 'directory' : 'file' };
	}

	async copy(
		src: string[],
		dst: string[],
		options: { overwrite: boolean; createParents: boolean; method: CopyMethod },
	): Promise<{ type: 'file' | 'directory'; filesCopied: number }> {
		if (samePath(src, dst)) throw new SmbError('Source and destination are the same', 'INVALID');
		const source = await this.stat(src);
		if (!source) throw new SmbError('Source not found', 'NOT_FOUND');
		if (source.isDirectory && startsWithPath(dst, src)) {
			throw new SmbError('Cannot copy a directory into itself', 'INVALID');
		}

		const target = await this.stat(dst);
		if (source.isDirectory) {
			if (target && !target.isDirectory) {
				throw new SmbError('Destination is a file, not a directory', 'EXISTS');
			}
			if (target && !options.overwrite) {
				throw new SmbError('Destination directory exists (enable Overwrite to merge into it)', 'EXISTS');
			}
		} else {
			if (target?.isDirectory) {
				throw new SmbError('Destination is a directory. Give the full target file path', 'EXISTS');
			}
			if (target && !options.overwrite) {
				throw new SmbError('Destination already exists (enable Overwrite to replace it)', 'EXISTS');
			}
		}

		return withTempDir(async (tmp) => {
			if (!source.isDirectory) {
				await this.copyFile(src, dst, tmp, options.method, options.createParents, options.overwrite);
				return { type: 'file' as const, filesCopied: 1 };
			}

			await this.mkdirs(dst, options.createParents);
			const entries = await this.list(src, true);
			const mapTarget = (e: EntryInfo): string[] => [...dst, ...e.path.slice(src.length)];

			const dirCommands = entries
				.filter((e) => e.isDirectory)
				.sort((a, b) => a.path.length - b.path.length)
				.map((e) => buildCommand('mkdir', joinSmb(mapTarget(e))));
			for (const batch of chunk(dirCommands, BATCH_SIZE)) {
				assertNoErrors(await this.exec(batch), [COLLISION]);
			}

			let filesCopied = 0;
			for (const e of entries.filter((x) => !x.isDirectory)) {
				await this.copyFile(e.path, mapTarget(e), tmp, options.method, false, options.overwrite);
				filesCopied++;
			}
			return { type: 'directory' as const, filesCopied };
		});
	}

	/**
	 * Server-side `scopy` when allowed and supported, otherwise download + upload.
	 * `scopy` never replaces an existing file (it fails with a name collision), so when the caller
	 * allows overwriting, a collision also falls back to download + upload, which does replace it.
	 */
	private async copyFile(
		src: string[],
		dst: string[],
		tmp: string,
		method: CopyMethod,
		createParents: boolean,
		overwrite: boolean,
	): Promise<void> {
		if (method === 'auto') {
			const cmd = buildCommand('scopy', joinSmb(src), joinSmb(dst));
			let out = await this.exec([cmd]);
			if (createParents && isNotFound(listStatuses(out))) {
				await this.mkdirs(dst.slice(0, -1));
				out = await this.exec([cmd]);
			}
			const statuses = listStatuses(out);
			const unsupported =
				hasCommandNotFound(out, 'scopy') ||
				statuses.some((s) => SCOPY_FALLBACK_STATUSES.has(s)) ||
				(overwrite && statuses.includes(COLLISION));
			if (!unsupported) {
				assertNoErrors(out);
				return;
			}
		}
		const local = join(tmp, 'transfer');
		await rm(local, { force: true });
		await this.download(src, local);
		await this.upload(local, dst, { overwrite: true, createParents });
	}
}
