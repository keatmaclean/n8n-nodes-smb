/**
 * Drives the node's operation layer with a mock n8n execution context and the
 * in-memory fake server. Verifies parameter plumbing and output shapes.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { Smb, describeError, executeItems, mergeInput, runOperation } from '../nodes/Smb/Smb.node';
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

/** A context for whole-node runs: several input items, each with its own parameter values. */
function itemsCtx(
	inputs: INodeExecutionData[],
	perItem: Array<Record<string, unknown>>,
	common: Record<string, unknown>,
	continueOnFail = false,
): IExecuteFunctions {
	const base = mockCtx({}) as unknown as { helpers: unknown };
	return {
		helpers: base.helpers,
		getInputData: () => inputs,
		getNode: () => ({ name: 'SMB' }),
		continueOnFail: () => continueOnFail,
		getNodeParameter: (name: string, i: number, fallback?: unknown) => {
			const own = perItem[i] ?? {};
			if (name in own) return own[name];
			if (name in common) return common[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`parameter "${name}" was not provided and has no fallback`);
		},
	} as unknown as IExecuteFunctions;
}

describe('include input fields', () => {
	const input = (extra: Record<string, unknown>): INodeExecutionData => ({
		json: { ClientID: 33, ClientName: 'Aetna', ...extra },
	});

	it('is off by default: only the SMB result is returned', async () => {
		const { share } = setup();
		const ctx = itemsCtx([input({ ClientPath: 'docs' })], [{ path: 'docs' }], { operation: 'exists' });
		const [out] = await executeItems(ctx, share, '');
		assert.deepEqual(out[0].json, { path: 'docs', exists: true, type: 'directory' });
	});

	it('keeps the incoming fields and adds the SMB result, for a single-item operation', async () => {
		const { share } = setup();
		const ctx = itemsCtx(
			[input({ ClientPath: 'docs' })],
			[{ path: 'docs' }],
			{ operation: 'exists', options: { includeInputFields: true } },
		);
		const [out] = await executeItems(ctx, share, '');
		assert.deepEqual(out[0].json, {
			ClientID: 33,
			ClientName: 'Aetna',
			ClientPath: 'docs',
			path: 'docs',
			exists: true,
			type: 'directory',
		});
		assert.deepEqual(out[0].pairedItem, { item: 0 });
	});

	it('works for every operation', async () => {
		const cases: Array<[string, Record<string, unknown>, string]> = [
			['list', { directoryPath: 'docs' }, 'name'],
			['search', { directoryPath: '', pattern: '*.csv', returnAll: true }, 'name'],
			['exists', { path: 'top.txt' }, 'exists'],
			['metadata', { path: 'top.txt' }, 'size'],
			['read', { path: 'top.txt', readAs: 'text' }, 'content'],
			['write', { path: 'out/w.txt', dataSource: 'text', textContent: 'w' }, 'success'],
			['create', { path: 'out/newdir', createType: 'directory' }, 'created'],
			['rename', { path: 'out/w.txt', newName: 'w2.txt' }, 'success'],
			['move', { sourcePath: 'out/w2.txt', destinationPath: 'out/w3.txt' }, 'success'],
			['copy', { sourcePath: 'out/w3.txt', destinationPath: 'out/w4.txt' }, 'filesCopied'],
			['remove', { path: 'out/w4.txt' }, 'removed'],
		];
		const { share } = setup();
		for (const [operation, params, resultField] of cases) {
			const ctx = itemsCtx([input({ Keep: operation })], [params], { operation, options: { includeInputFields: true } });
			const [out] = await executeItems(ctx, share, '');
			assert.ok(out.length >= 1, `${operation} returned nothing`);
			for (const o of out) {
				assert.equal(o.json.ClientID, 33, `${operation} lost ClientID`);
				assert.equal(o.json.Keep, operation, `${operation} lost the input field`);
			}
			assert.ok(resultField in out[0].json, `${operation} is missing its own result field ${resultField}`);
		}
	});

	it('copies the incoming fields onto every result row of a multi-row operation', async () => {
		const { share } = setup();
		const ctx = itemsCtx([input({})], [{ directoryPath: 'docs' }], { operation: 'list', options: { includeInputFields: true } });
		const [out] = await executeItems(ctx, share, '');
		assert.equal(out.length, 3);
		for (const o of out) {
			assert.equal(o.json.ClientName, 'Aetna');
			assert.ok(typeof o.json.name === 'string');
		}
	});

	it('batched List over many items keeps each item\'s own fields and order', async () => {
		const fake = new FakeSmb();
		for (let n = 1; n <= 5; n++) fake.addFile(`d${n}/f${n}.txt`, String(n));
		const share = new SmbShare(testCredentials(), fake.runner);
		const inputs = [1, 2, 3, 4, 5].map((n) => ({ json: { ClientID: n, ClientPath: `d${n}` } }));
		const perItem = inputs.map((i) => ({ directoryPath: i.json.ClientPath }));
		const ctx = itemsCtx(inputs, perItem, { operation: 'list', options: { includeInputFields: true }, entryType: 'file', returnAll: true });
		const [out] = await executeItems(ctx, share, '');
		assert.equal(fake.sessions.length, 1, 'expected the batched single-session path');
		assert.deepEqual(out.map((o) => [o.json.ClientID, o.json.name]), [[1, 'f1.txt'], [2, 'f2.txt'], [3, 'f3.txt'], [4, 'f4.txt'], [5, 'f5.txt']]);
		assert.deepEqual(out.map((o) => o.pairedItem), [0, 1, 2, 3, 4].map((item) => ({ item })));
	});

	it('does not lose an input item whose folder is empty', async () => {
		const fake = new FakeSmb();
		fake.addDir('empty');
		fake.addFile('full/a.txt', 'a');
		const share = new SmbShare(testCredentials(), fake.runner);
		const inputs = [{ json: { id: 'E' } }, { json: { id: 'F' } }];
		const perItem = [{ directoryPath: 'empty' }, { directoryPath: 'full' }];
		const on = await executeItems(itemsCtx(inputs, perItem, { operation: 'list', options: { includeInputFields: true }, returnAll: true }), share, '');
		assert.deepEqual(on[0].map((o) => o.json.id), ['E', 'F']);
		assert.equal(on[0][0].json.name, undefined);
		assert.equal(on[0][1].json.name, 'a.txt');
		// Off: an empty folder produces no output, exactly as before.
		const off = await executeItems(itemsCtx(inputs, perItem, { operation: 'list', returnAll: true }), share, '');
		assert.deepEqual(off[0].map((o) => o.json.name), ['a.txt']);
	});

	it('keeps the incoming fields on an item that failed, when Continue On Fail is on', async () => {
		const { share } = setup();
		const inputs = [{ json: { id: 'ok' } }, { json: { id: 'bad' } }];
		const perItem = [{ directoryPath: 'docs' }, { directoryPath: 'nope' }];
		const ctx = itemsCtx(inputs, perItem, { operation: 'list', options: { includeInputFields: true }, returnAll: true }, true);
		const [out] = await executeItems(ctx, share, '');
		const bad = out.find((o) => o.json.id === 'bad')!;
		assert.equal(bad.json.error, 'Directory not found');
		assert.equal(out.filter((o) => o.json.id === 'ok').length, 3);
		// single-item path too
		const single = await executeItems(
			itemsCtx([{ json: { id: 'x' } }], [{ path: 'nope', ignoreMissing: false }], { operation: 'metadata', options: { includeInputFields: true } }, true),
			share,
			'',
		);
		assert.equal(single[0][0].json.id, 'x');
		assert.match(String(single[0][0].json.error), /not found/i);
	});

	it('still stops the run on an error when Continue On Fail is off', async () => {
		const { share } = setup();
		const ctx = itemsCtx([{ json: { id: 1 } }], [{ path: 'nope' }], { operation: 'metadata', options: { includeInputFields: true } });
		await assert.rejects(executeItems(ctx, share, ''), /not found/i);
	});

	it('lets the SMB result win when a field name collides', () => {
		const merged = mergeInput({ json: { path: 'input-path', size: 'input-size', keep: 1 } }, { json: { path: 'smb-path', size: 8 }, pairedItem: { item: 0 } });
		assert.deepEqual(merged.json, { path: 'smb-path', size: 8, keep: 1 });
	});

	it('passes binary data through, and lets a read result replace a same-named field', () => {
		const inBin = { data: { data: 'AAA', mimeType: 'text/plain', fileName: 'in.txt' }, other: { data: 'OOO', mimeType: 'text/plain' } };
		const outBin = { data: { data: 'BBB', mimeType: 'text/plain', fileName: 'read.txt' } };
		const merged = mergeInput({ json: {}, binary: inBin }, { json: {}, binary: outBin, pairedItem: { item: 0 } });
		assert.equal(merged.binary!.data.fileName, 'read.txt');
		assert.equal(merged.binary!.other.data, 'OOO');
		assert.deepEqual(Object.keys(merged.binary!).sort(), ['data', 'other']);
		assert.equal(mergeInput({ json: { a: 1 } }, { json: {}, pairedItem: { item: 0 } }).binary, undefined);
	});

	it('copies values, so editing an output item cannot change the input or sibling outputs', () => {
		const inputItem: INodeExecutionData = { json: { nested: { n: 1 }, list: [1, 2] }, binary: { b: { data: 'X', mimeType: 'a/b' } } };
		const a = mergeInput(inputItem, { json: { x: 1 }, pairedItem: { item: 0 } });
		const b = mergeInput(inputItem, { json: { x: 2 }, pairedItem: { item: 0 } });
		(a.json.nested as { n: number }).n = 99;
		(a.json.list as number[]).push(3);
		a.binary!.b.data = 'CHANGED';
		assert.deepEqual(inputItem.json, { nested: { n: 1 }, list: [1, 2] });
		assert.equal(inputItem.binary!.b.data, 'X');
		assert.deepEqual(b.json.nested, { n: 1 });
		assert.equal(b.binary!.b.data, 'X');
	});

	it('is offered for every operation, inside the Options dropdown and off by default', () => {
		const opts = new Smb().description.properties.find((x) => x.name === 'options')!;
		assert.equal(opts.type, 'collection');
		assert.equal(opts.displayOptions, undefined, 'must be shown for every operation');
		assert.deepEqual(opts.default, {});
		const p = (opts.options as Array<{ name: string; type: string; default: unknown }>).find((x) => x.name === 'includeInputFields')!;
		assert.equal(p.type, 'boolean');
		assert.equal(p.default, false);
		// no loose top-level switch is left behind
		assert.equal(new Smb().description.properties.find((x) => x.name === 'includeInputFields'), undefined);
	});

	it('leaves everything off when the Options collection is empty or missing', async () => {
		const { share } = setup();
		for (const options of [{}, undefined]) {
			const common: Record<string, unknown> = { operation: 'exists' };
			if (options !== undefined) common.options = options;
			const [out] = await executeItems(itemsCtx([{ json: { keep: 1 } }], [{ path: 'docs' }], common), share, '');
			assert.deepEqual(out[0].json, { path: 'docs', exists: true, type: 'directory' });
		}
	});
});

describe('leading slash on output paths', () => {
	const slash = { options: { includeLeadingSlash: true } };

	it('is off by default: paths have no leading slash, exactly as before', async () => {
		const { run } = setup();
		const items = await run('list', { directoryPath: 'docs' });
		assert.ok(items.every((i) => !String(i.json.path).startsWith('/')));
		assert.equal(items[0].json.parentPath, 'docs');
		assert.equal((await run('exists', { path: 'docs' }))[0].json.path, 'docs');
	});

	it('adds the slash to list and search results, including parentPath', async () => {
		const { run } = setup();
		const list = await run('list', { directoryPath: 'docs', ...slash });
		assert.deepEqual(names(list), ['/docs/notes.TXT', '/docs/report.csv', '/docs/sub']);
		assert.ok(list.every((i) => i.json.parentPath === '/docs'));
		const search = await run('search', { directoryPath: '', pattern: '*.csv', returnAll: true, ...slash });
		assert.deepEqual(names(search), ['/docs/report.csv', '/docs/sub/deep/data.csv']);
	});

	it('shows items at the top level with a parent of "/"', async () => {
		const { run } = setup();
		const top = (await run('list', { directoryPath: '', entryType: 'file', ...slash }))[0];
		assert.equal(top.json.path, '/top.txt');
		assert.equal(top.json.parentPath, '/');
		const off = (await run('list', { directoryPath: '', entryType: 'file' }))[0];
		assert.equal(off.json.parentPath, '');
	});

	it('does not double the slash when the path or the base path already has one', async () => {
		const { fake, run } = setup(['base']);
		fake.addFile('base/x/y.txt', '1');
		assert.equal((await run('list', { directoryPath: '/x/', ...slash }))[0].json.path, '/x/y.txt');
		assert.equal((await run('exists', { path: '//x//y.txt//', ...slash }))[0].json.path, '/x/y.txt');
	});

	it('applies to every operation that reports a path', async () => {
		const { run } = setup();
		assert.equal((await run('exists', { path: 'top.txt', ...slash }))[0].json.path, '/top.txt');
		assert.equal((await run('metadata', { path: 'top.txt', ...slash }))[0].json.path, '/top.txt');
		assert.equal((await run('read', { path: 'top.txt', readAs: 'text', ...slash }))[0].json.path, '/top.txt');
		assert.equal((await run('write', { path: 'out/w.txt', dataSource: 'text', textContent: 'w', ...slash }))[0].json.path, '/out/w.txt');
		assert.equal((await run('create', { path: 'out/d', createType: 'directory', ...slash }))[0].json.path, '/out/d');
		assert.equal((await run('create', { path: 'out/f.txt', createType: 'file', dataSource: 'text', textContent: '', ...slash }))[0].json.path, '/out/f.txt');
		const ren = (await run('rename', { path: 'out/w.txt', newName: 'w2.txt', ...slash }))[0].json;
		assert.deepEqual([ren.source, ren.destination], ['/out/w.txt', '/out/w2.txt']);
		const mv = (await run('move', { sourcePath: 'out/w2.txt', destinationPath: 'out/w3.txt', ...slash }))[0].json;
		assert.deepEqual([mv.source, mv.destination], ['/out/w2.txt', '/out/w3.txt']);
		const cp = (await run('copy', { sourcePath: 'out/w3.txt', destinationPath: 'out/w4.txt', ...slash }))[0].json;
		assert.deepEqual([cp.source, cp.destination], ['/out/w3.txt', '/out/w4.txt']);
		assert.equal((await run('remove', { path: 'out/w4.txt', ...slash }))[0].json.path, '/out/w4.txt');
	});

	it('only changes how paths are shown, never which path is used', async () => {
		const { fake, run } = setup();
		await run('write', { path: 'out/same.txt', dataSource: 'text', textContent: 'v', ...slash });
		assert.equal(fake.read('out/same.txt'), 'v');
		// The fake ignores leading slashes when looking paths up, so check what was actually sent.
		const sent = fake.sessions.flat().filter((c) => c.startsWith('put '));
		assert.ok(sent.length > 0);
		for (const c of sent) assert.ok(c.endsWith('"out\\same.txt"'), c);
	});

	it('is also applied by the batched list over many items', async () => {
		const fake = new FakeSmb();
		for (let n = 1; n <= 3; n++) fake.addFile(`d${n}/f${n}.txt`, String(n));
		const share = new SmbShare(testCredentials(), fake.runner);
		const inputs = [1, 2, 3].map((n) => ({ json: { n } }));
		const per = inputs.map((x) => ({ directoryPath: `d${x.json.n}` }));
		const [on] = await executeItems(itemsCtx(inputs, per, { operation: 'list', returnAll: true, ...slash }), share, '');
		assert.equal(fake.sessions.length, 1, 'expected the batched path');
		assert.deepEqual(on.map((o) => o.json.path), ['/d1/f1.txt', '/d2/f2.txt', '/d3/f3.txt']);
		const [off] = await executeItems(itemsCtx(inputs, per, { operation: 'list', returnAll: true }), share, '');
		assert.deepEqual(off.map((o) => o.json.path), ['d1/f1.txt', 'd2/f2.txt', 'd3/f3.txt']);
	});

	it('works together with Include Input Fields', async () => {
		const { share } = setup();
		const ctx = itemsCtx([{ json: { ClientID: 33, path: 'input-path' } }], [{ path: 'docs' }], { operation: 'exists', options: { includeInputFields: true, includeLeadingSlash: true } });
		const [out] = await executeItems(ctx, share, '');
		assert.deepEqual(out[0].json, { ClientID: 33, path: '/docs', exists: true, type: 'directory' });
	});

	it('is offered inside the Options dropdown and off by default', () => {
		const opts = new Smb().description.properties.find((x) => x.name === 'options')!;
		const p = (opts.options as Array<{ name: string; type: string; default: unknown }>).find((x) => x.name === 'includeLeadingSlash')!;
		assert.equal(p.type, 'boolean');
		assert.equal(p.default, false);
		assert.equal(new Smb().description.properties.find((x) => x.name === 'includeLeadingSlash'), undefined);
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
