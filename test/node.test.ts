/**
 * Drives the node's operation layer with a mock n8n execution context and the
 * in-memory fake server. Verifies parameter plumbing and output shapes.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { Smb, describeError, runOperation } from '../nodes/Smb/Smb.node';
import { SmbPathError } from '../nodes/Smb/pathUtils';
import { SmbError } from '../nodes/Smb/smbClient';
import { SmbShare } from '../nodes/Smb/smbShare';
import { FakeSmb, testCredentials } from './fakeSmb';

interface MockOptions {
	binaryInput?: Buffer;
}

function mockCtx(params: Record<string, unknown>, options: MockOptions = {}): IExecuteFunctions {
	return {
		getNodeParameter: (name: string, _i: number, fallback?: unknown) => {
			if (name in params) return params[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`parameter "${name}" was not provided and has no fallback`);
		},
		helpers: {
			assertBinaryData: () => ({ data: '', mimeType: 'text/plain' }),
			getBinaryDataBuffer: async () => options.binaryInput ?? Buffer.alloc(0),
			prepareBinaryData: async (stream: AsyncIterable<Buffer>, fileName?: string) => {
				const chunks: Buffer[] = [];
				for await (const c of stream) chunks.push(Buffer.from(c));
				return { data: Buffer.concat(chunks).toString('base64'), mimeType: 'application/octet-stream', fileName };
			},
		},
	} as unknown as IExecuteFunctions;
}

function setup(base: string[] = []) {
	const fake = new FakeSmb();
	fake.addFile('docs/report.csv', 'a,b\n1,2\n');
	fake.addFile('docs/notes.TXT', 'hello');
	fake.addFile('docs/sub/deep/data.csv', 'x');
	fake.addFile('top.txt', 'top');
	const share = new SmbShare(testCredentials({ baseSegments: base }), fake.runner);
	const run = (operation: string, params: Record<string, unknown>, o?: MockOptions): Promise<INodeExecutionData[]> =>
		runOperation(mockCtx({ operation, ...params }, o), share, operation, 0);
	return { fake, share, run };
}

const names = (items: INodeExecutionData[]): string[] => items.map((i) => String(i.json.path)).sort();

describe('list', () => {
	it('lists a directory with the documented output fields', async () => {
		const { run } = setup();
		const items = await run('list', { directoryPath: 'docs' });
		assert.deepEqual(names(items), ['docs/notes.TXT', 'docs/report.csv', 'docs/sub']);
		const csv = items.find((i) => i.json.name === 'report.csv')!;
		assert.equal(csv.json.type, 'file');
		assert.equal(csv.json.isDirectory, false);
		assert.equal(csv.json.size, 8);
		assert.equal(csv.json.parentPath, 'docs');
		assert.equal(csv.json.modified, new Date(2024, 0, 15, 9, 30, 5).toISOString());
		assert.deepEqual(csv.pairedItem, { item: 0 });
	});

	it('supports recursion, entry type filter and limits', async () => {
		const { run } = setup();
		const files = await run('list', { directoryPath: '', recursive: true, entryType: 'file', returnAll: true });
		assert.deepEqual(names(files), ['docs/notes.TXT', 'docs/report.csv', 'docs/sub/deep/data.csv', 'top.txt']);
		const dirs = await run('list', { directoryPath: '', recursive: true, entryType: 'directory', returnAll: true });
		assert.deepEqual(names(dirs), ['docs', 'docs/sub', 'docs/sub/deep']);
		const limited = await run('list', { directoryPath: '', recursive: true, returnAll: false, limit: 2 });
		assert.equal(limited.length, 2);
	});

	it('reports paths relative to the base path', async () => {
		const { fake, run } = setup(['base']);
		fake.addFile('base/x/y.txt', '1');
		const items = await run('list', { directoryPath: 'x' });
		assert.equal(items[0].json.path, 'x/y.txt');
	});
});

describe('search', () => {
	it('matches globs on names, case-insensitively', async () => {
		const { run } = setup();
		const items = await run('search', { directoryPath: '', pattern: '*.csv', returnAll: true });
		assert.deepEqual(names(items), ['docs/report.csv', 'docs/sub/deep/data.csv']);
		const txt = await run('search', { directoryPath: '', pattern: '*.txt', returnAll: true });
		assert.deepEqual(names(txt), ['docs/notes.TXT', 'top.txt']);
	});

	it('honours case sensitivity, regex, path matching, scope and entry type', async () => {
		const { run } = setup();
		const cs = await run('search', { directoryPath: '', pattern: '*.txt', caseSensitive: true, returnAll: true });
		assert.deepEqual(names(cs), ['top.txt']);
		const re = await run('search', { directoryPath: '', pattern: '^(report|data)\\.csv$', patternType: 'regex', returnAll: true });
		assert.deepEqual(names(re), ['docs/report.csv', 'docs/sub/deep/data.csv']);
		const byPath = await run('search', { directoryPath: 'docs', pattern: 'sub/**', matchOn: 'path', returnAll: true });
		assert.deepEqual(names(byPath), ['docs/sub/deep', 'docs/sub/deep/data.csv']);
		const dirs = await run('search', { directoryPath: '', pattern: 'd*', entryType: 'directory', returnAll: true });
		assert.deepEqual(names(dirs), ['docs', 'docs/sub/deep']);
	});

	it('rejects empty and invalid patterns', async () => {
		const { run } = setup();
		await assert.rejects(run('search', { directoryPath: '', pattern: '' }), SmbPathError);
		await assert.rejects(run('search', { directoryPath: '', pattern: '(', patternType: 'regex' }), /Invalid pattern/);
	});
});

describe('exists / metadata', () => {
	it('reports existence and type', async () => {
		const { run } = setup();
		assert.deepEqual((await run('exists', { path: 'docs/report.csv' }))[0].json, { path: 'docs/report.csv', exists: true, type: 'file' });
		assert.deepEqual((await run('exists', { path: 'docs' }))[0].json, { path: 'docs', exists: true, type: 'directory' });
		assert.deepEqual((await run('exists', { path: 'nope/x' }))[0].json, { path: 'nope/x', exists: false, type: null });
	});

	it('returns metadata, optionally with extended info, and errors when missing', async () => {
		const { run } = setup();
		const m = (await run('metadata', { path: 'docs/report.csv' }))[0].json;
		assert.equal(m.size, 8);
		assert.equal(m.extended, undefined);
		const x = (await run('metadata', { path: 'docs/report.csv', extendedInfo: true }))[0].json;
		assert.equal((x.extended as Record<string, string>).altname, 'REPORT.CSV');
		await assert.rejects(run('metadata', { path: 'missing' }), (e) => e instanceof SmbError && e.code === 'NOT_FOUND');
	});
});

describe('read / write / create', () => {
	it('reads as binary and as text', async () => {
		const { run } = setup();
		const bin = (await run('read', { path: 'docs/report.csv', readAs: 'binary', binaryPropertyName: 'file', maxFileSizeMb: 10 }))[0];
		assert.equal(Buffer.from(bin.binary!.file.data, 'base64').toString(), 'a,b\n1,2\n');
		assert.equal(bin.binary!.file.fileName, 'report.csv');
		assert.equal(bin.json.name, 'report.csv');
		const txt = (await run('read', { path: 'docs/report.csv', readAs: 'text', maxFileSizeMb: 10 }))[0];
		assert.equal(txt.json.content, 'a,b\n1,2\n');
	});

	it('enforces the size limit on read', async () => {
		const { fake, run } = setup();
		fake.addFile('big.bin', Buffer.alloc(2 * 1024 * 1024));
		await assert.rejects(run('read', { path: 'big.bin', readAs: 'text', maxFileSizeMb: 1 }), /exceeds the configured limit/);
		assert.equal((await run('read', { path: 'big.bin', readAs: 'text', maxFileSizeMb: 0 })).length, 1);
	});

	it('writes text and binary content, creating parents', async () => {
		const { fake, run } = setup();
		const t = (await run('write', { path: 'out/a/hello.txt', dataSource: 'text', textContent: 'héllo' }))[0].json;
		assert.deepEqual(t, { path: 'out/a/hello.txt', size: 6, success: true });
		assert.equal(fake.read('out/a/hello.txt'), 'héllo');
		await run('write', { path: 'out/bin.dat', dataSource: 'binary', binaryPropertyName: 'data' }, { binaryInput: Buffer.from('BIN') });
		assert.equal(fake.read('out/bin.dat'), 'BIN');
	});

	it('write respects overwrite and parent-directory flags', async () => {
		const { fake, run } = setup();
		await assert.rejects(run('write', { path: 'top.txt', dataSource: 'text', textContent: 'x', overwrite: false }), /already exists/);
		assert.equal(fake.read('top.txt'), 'top');
		await run('write', { path: 'top.txt', dataSource: 'text', textContent: 'new', overwrite: true });
		assert.equal(fake.read('top.txt'), 'new');
		await assert.rejects(
			run('write', { path: 'zzz/f.txt', dataSource: 'text', textContent: 'x', createParentDirectories: false }),
			(e) => e instanceof SmbError && e.code === 'NOT_FOUND',
		);
	});

	it('creates directories (idempotently) and files (never overwriting)', async () => {
		const { fake, run } = setup();
		assert.deepEqual((await run('create', { path: 'new/dir', createType: 'directory' }))[0].json, { path: 'new/dir', type: 'directory', created: true });
		assert.equal((await run('create', { path: 'new/dir', createType: 'directory' }))[0].json.created, false);
		const f = (await run('create', { path: 'new/dir/empty.txt', createType: 'file', dataSource: 'text', textContent: '' }))[0].json;
		assert.deepEqual(f, { path: 'new/dir/empty.txt', type: 'file', created: true, size: 0 });
		assert.ok(fake.has('new/dir/empty.txt'));
		await assert.rejects(run('create', { path: 'top.txt', createType: 'file', dataSource: 'text', textContent: 'x' }), /already exists/);
	});
});

describe('remove / move / rename / copy', () => {
	it('removes with recursive and ignoreMissing', async () => {
		const { fake, run } = setup();
		assert.deepEqual((await run('remove', { path: 'top.txt' }))[0].json, { path: 'top.txt', removed: true, type: 'file' });
		await assert.rejects(run('remove', { path: 'docs' }), /not empty/);
		assert.equal((await run('remove', { path: 'docs', recursive: true }))[0].json.type, 'directory');
		assert.deepEqual(fake.paths(), []);
		assert.equal((await run('remove', { path: 'gone', ignoreMissing: true }))[0].json.removed, false);
	});

	it('moves and renames', async () => {
		const { fake, run } = setup();
		const mv = (await run('move', { sourcePath: 'top.txt', destinationPath: 'moved/top.txt' }))[0].json;
		assert.deepEqual(mv, { source: 'top.txt', destination: 'moved/top.txt', type: 'file', success: true });
		assert.equal(fake.read('moved/top.txt'), 'top');
		const rn = (await run('rename', { path: 'docs/report.csv', newName: 'final.csv' }))[0].json;
		assert.deepEqual(rn, { source: 'docs/report.csv', destination: 'docs/final.csv', type: 'file', success: true });
		assert.ok(fake.has('docs/final.csv') && !fake.has('docs/report.csv'));
	});

	it('rename only accepts a bare name and never overwrites', async () => {
		const { run } = setup();
		await assert.rejects(run('rename', { path: 'top.txt', newName: 'sub/x.txt' }), /single file or folder name/);
		await assert.rejects(run('rename', { path: 'top.txt', newName: '..' }), SmbPathError);
		await assert.rejects(run('rename', { path: 'docs/report.csv', newName: 'notes.txt' }), /already exists/);
	});

	it('copies files and directories and reports counts', async () => {
		const { fake, run } = setup();
		const f = (await run('copy', { sourcePath: 'top.txt', destinationPath: 'copy/top.txt' }))[0].json;
		assert.deepEqual(f, { source: 'top.txt', destination: 'copy/top.txt', type: 'file', filesCopied: 1, success: true });
		const d = (await run('copy', { sourcePath: 'docs', destinationPath: 'docs-copy', copyMethod: 'transfer' }))[0].json;
		assert.equal(d.type, 'directory');
		assert.equal(d.filesCopied, 3);
		assert.equal(fake.read('docs-copy/sub/deep/data.csv'), 'x');
	});
});

describe('safety and errors', () => {
	it('rejects traversal and injection through every path parameter', async () => {
		const { fake, run } = setup();
		const sessionsBefore = fake.sessions.length;
		const cases: Array<[string, Record<string, unknown>]> = [
			['read', { path: '../etc/passwd' }],
			['exists', { path: 'a;b' }],
			['remove', { path: '*' }],
			['move', { sourcePath: 'top.txt', destinationPath: '../out.txt' }],
			['copy', { sourcePath: 'x"y', destinationPath: 'z' }],
			['write', { path: 'a?b', dataSource: 'text', textContent: '' }],
			['list', { directoryPath: 'a/../..' }],
			['remove', { path: '' }],
			['remove', { path: '/' }],
		];
		for (const [op, p] of cases) {
			await assert.rejects(run(op, p), SmbPathError, `${op} ${JSON.stringify(p)}`);
		}
		assert.equal(fake.sessions.length, sessionsBefore);
	});

	it('refuses to touch the share root or base path itself', async () => {
		const { fake, run } = setup(['base']);
		fake.addDir('base');
		await assert.rejects(run('remove', { path: '' }), SmbPathError);
		await assert.rejects(run('rename', { path: '', newName: 'x' }), SmbPathError);
		await assert.rejects(run('move', { sourcePath: '', destinationPath: 'x' }), SmbPathError);
	});

	it('describeError redacts secrets and hides debug detail by default', () => {
		const err = new SmbError('Authentication failed', 'AUTH');
		err.detail = 'raw output hunter2';
		assert.equal(describeError(err, ['hunter2']), 'Authentication failed');
		process.env.N8N_SMB_DEBUG = 'true';
		try {
			assert.equal(describeError(err, ['hunter2']), 'Authentication failed [raw output ***]');
		} finally {
			delete process.env.N8N_SMB_DEBUG;
		}
		assert.equal(describeError(new Error('boom hunter2'), ['hunter2']), 'Unexpected error: boom ***');
	});
});

describe('node description', () => {
	const props = new Smb().description.properties;

	it('offers every operation, alphabetised, as the file manager node does', () => {
		const op = props.find((p) => p.name === 'operation')!;
		const values = op.options!.map((o) => (o as { value: unknown }).value);
		assert.deepEqual(values, ['copy', 'create', 'exists', 'list', 'metadata', 'move', 'read', 'remove', 'rename', 'search', 'write']);
		assert.deepEqual([...values].sort(), values);
	});

	it('is not exposed to AI agents by default', () => {
		assert.equal(new Smb().description.usableAsTool, undefined);
	});

	it('only reuses a parameter name when the display conditions cannot overlap', () => {
		const ops = (p: (typeof props)[number]): string[] => (p.displayOptions?.show?.operation as string[] | undefined) ?? [];
		const byName = new Map<string, typeof props>();
		for (const p of props) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
		for (const [name, defs] of byName) {
			if (defs.length < 2) continue;
			for (let a = 0; a < defs.length; a++) {
				for (let b = a + 1; b < defs.length; b++) {
					const shared = ops(defs[a]).filter((o) => ops(defs[b]).includes(o));
					if (shared.length === 0) continue;
					// Same operation: they must be separated by another condition (e.g. createType).
					const ka = Object.keys(defs[a].displayOptions?.show ?? {});
					const kb = Object.keys(defs[b].displayOptions?.show ?? {});
					assert.ok(ka.join() !== kb.join() || shared.length === 0, `parameter "${name}" is ambiguous for ${shared.join(',')}`);
				}
			}
		}
	});

	it('every parameter an operation reads is defined for that operation', () => {
		const shown = (op: string): Set<string> =>
			new Set(props.filter((p) => { const o = p.displayOptions?.show?.operation as string[] | undefined; return !o || o.includes(op); }).map((p) => p.name));
		const expectations: Record<string, string[]> = {
			list: ['directoryPath', 'recursive', 'entryType', 'returnAll', 'limit'],
			search: ['directoryPath', 'pattern', 'patternType', 'matchOn', 'caseSensitive', 'entryType', 'returnAll', 'limit'],
			exists: ['path'],
			metadata: ['path', 'extendedInfo'],
			read: ['path', 'readAs', 'binaryPropertyName', 'maxFileSizeMb'],
			write: ['path', 'dataSource', 'binaryPropertyName', 'textContent', 'overwrite', 'createParentDirectories'],
			create: ['path', 'createType', 'dataSource', 'textContent', 'createParentDirectories'],
			remove: ['path', 'recursive', 'ignoreMissing'],
			move: ['sourcePath', 'destinationPath', 'overwrite', 'createParentDirectories'],
			rename: ['path', 'newName'],
			copy: ['sourcePath', 'destinationPath', 'overwrite', 'createParentDirectories', 'copyMethod'],
		};
		for (const [op, names] of Object.entries(expectations)) {
			for (const n of names) assert.ok(shown(op).has(n), `${op} is missing parameter ${n}`);
		}
	});
});
