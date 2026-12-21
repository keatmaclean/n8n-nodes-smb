import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { SmbPathError } from '../nodes/Smb/pathUtils';
import { SmbError, mapPool, withTempDir } from '../nodes/Smb/smbClient';
import type { SmbErrorCode } from '../nodes/Smb/smbClient';
import { SmbShare } from '../nodes/Smb/smbShare';
import { FakeSmb, testCredentials } from './fakeSmb';
import type { FakeOptions } from './fakeSmb';

function setup(options: FakeOptions = {}, base: string[] = []) {
	const fake = new FakeSmb(options);
	const share = new SmbShare(testCredentials({ baseSegments: base }), fake.runner);
	return { fake, share };
}

async function rejectsWith(promise: Promise<unknown>, code: SmbErrorCode): Promise<void> {
	await assert.rejects(promise, (e: unknown) => e instanceof SmbError && e.code === code);
}

function seed(fake: FakeSmb): void {
	fake.addFile('a.txt', 'alpha');
	fake.addFile('docs/b.txt', 'bravo');
	fake.addFile('docs/sub/c.txt', 'charlie');
	fake.addDir('empty');
}

describe('paths and base path', () => {
	it('prepends the base path, rejects traversal and empty paths, and hides the base in output', () => {
		const { share } = setup({}, ['n8n', 'exports']);
		assert.deepEqual(share.resolve('x/y.txt'), ['n8n', 'exports', 'x', 'y.txt']);
		assert.equal(share.display(['n8n', 'exports', 'x', 'y.txt']), 'x/y.txt');
		assert.throws(() => share.resolve('../secret'), SmbPathError);
		assert.throws(() => share.resolve(''), SmbPathError);
		assert.deepEqual(share.resolve('', { allowEmpty: true }), ['n8n', 'exports']);
	});

	it('confines list/stat to the base path', async () => {
		const { fake, share } = setup({}, ['n8n']);
		fake.addFile('n8n/in.txt', '1');
		fake.addFile('outside.txt', '2');
		const names = (await share.list(share.resolve('', { allowEmpty: true }), false)).map((e) => e.name);
		assert.deepEqual(names, ['in.txt']);
		assert.equal(await share.stat(share.resolve('outside.txt')), null);
	});
});

describe('list', () => {
	for (const headerForFirstDir of [false, true]) {
		it(`lists recursively with correct parents (header on first dir: ${headerForFirstDir})`, async () => {
			const { fake, share } = setup({ headerForFirstDir });
			seed(fake);
			const entries = await share.list([], true);
			assert.deepEqual(
				entries.map((e) => e.path.join('/')).sort(),
				['a.txt', 'docs', 'docs/b.txt', 'docs/sub', 'docs/sub/c.txt', 'empty'],
			);
			assert.equal(entries.find((e) => e.name === 'docs')?.isDirectory, true);
			assert.equal(entries.find((e) => e.name === 'c.txt')?.size, 7);
		});
	}

	it('lists one level and a subdirectory', async () => {
		const { fake, share } = setup();
		seed(fake);
		assert.deepEqual((await share.list([], false)).map((e) => e.name), ['a.txt', 'docs', 'empty']);
		assert.deepEqual((await share.list(['docs'], false)).map((e) => e.name), ['b.txt', 'sub']);
		assert.deepEqual(await share.list(['empty'], false), []);
	});

	it('reports a missing directory as NOT_FOUND', async () => {
		const { share } = setup();
		await rejectsWith(share.list(['nope'], false), 'NOT_FOUND');
	});
});

describe('mapPool', () => {
	it('keeps input order, respects the limit and propagates the first failure', async () => {
		let active = 0;
		let peak = 0;
		const out = await mapPool([5, 1, 4, 2, 3, 6], 2, async (n) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, n));
			active--;
			return n * 10;
		});
		assert.deepEqual(out, [50, 10, 40, 20, 30, 60]);
		assert.equal(peak, 2);
		await assert.rejects(
			mapPool([1, 2, 3, 4], 2, async (n) => {
				if (n === 2) throw new Error('boom');
				return n;
			}),
			/boom/,
		);
		assert.deepEqual(await mapPool([], 4, async (n: number) => n), []);
	});
});

describe('listMany', () => {
	it('lists several directories in a single session, in order, isolating failures', async () => {
		const { fake, share } = setup();
		seed(fake);
		const res = await share.listMany([['docs'], ['nope'], ['empty'], []], false);
		assert.equal(fake.sessions.length, 1);
		assert.deepEqual((res[0] as { name: string }[]).map((e) => e.name), ['b.txt', 'sub']);
		assert.ok(res[1] instanceof SmbError && res[1].code === 'NOT_FOUND');
		assert.deepEqual(res[2], []);
		assert.deepEqual((res[3] as { name: string }[]).map((e) => e.name), ['a.txt', 'docs', 'empty']);
	});

	it('lists recursively with correct parents', async () => {
		const { fake, share } = setup();
		seed(fake);
		const res = await share.listMany([['docs'], ['empty']], true);
		assert.deepEqual(
			(res[0] as { path: string[] }[]).map((e) => e.path.join('/')).sort(),
			['docs/b.txt', 'docs/sub', 'docs/sub/c.txt'],
		);
		assert.deepEqual(res[1], []);
	});

	it('caps a session at 50 directories so one slow batch cannot hit the timeout', async () => {
		const { fake, share } = setup();
		for (let n = 0; n < 250; n++) fake.addFile(`d${n}/f.txt`, String(n));
		const dirs = Array.from({ length: 250 }, (_, n) => [`d${n}`]);
		const res = await share.listMany(dirs, false);
		assert.equal(fake.sessions.length, 5);
		for (const s of fake.sessions) assert.ok(s.filter((c) => c.startsWith('ls ')).length <= 50);
		assert.equal(res.length, 250);
		assert.ok(res.every((r, n) => Array.isArray(r) && r[0].path.join('/') === `d${n}/f.txt`));
	});

	it('spreads the work over the configured number of parallel sessions, keeping order', async () => {
		const fake = new FakeSmb();
		for (let n = 0; n < 200; n++) fake.addFile(`d${n}/f${n}.txt`, String(n));
		const share = new SmbShare(testCredentials({ parallelSessions: 4 }), fake.runner);
		const dirs = Array.from({ length: 200 }, (_, n) => [`d${n}`]);
		const res = await share.listMany(dirs, false);
		assert.equal(fake.sessions.length, 4);
		assert.deepEqual(
			fake.sessions.map((s) => s.filter((c) => c.startsWith('ls ')).length),
			[50, 50, 50, 50],
		);
		assert.ok(res.every((r, n) => Array.isArray(r) && r[0].name === `f${n}.txt`));
	});

	it('never runs more sessions at once than configured', async () => {
		const fake = new FakeSmb();
		for (let n = 0; n < 300; n++) fake.addFile(`d${n}/f.txt`, 'x');
		let active = 0;
		let peak = 0;
		const slow: typeof fake.runner = async (cred, cmds) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, 15));
			try {
				return await fake.runner(cred, cmds);
			} finally {
				active--;
			}
		};
		const share = new SmbShare(testCredentials({ parallelSessions: 3 }), slow);
		await share.listMany(Array.from({ length: 300 }, (_, n) => [`d${n}`]), false);
		assert.ok(peak <= 3, `peak concurrency was ${peak}`);
		assert.ok(peak > 1, 'expected sessions to overlap');
	});

	it('uses a single session by default', async () => {
		const { fake, share } = setup();
		for (let n = 0; n < 40; n++) fake.addFile(`d${n}/f.txt`, 'x');
		await share.listMany(Array.from({ length: 40 }, (_, n) => [`d${n}`]), false);
		assert.equal(fake.sessions.length, 1);
	});

	it('lets a failing session reject the whole call', async () => {
		const fake = new FakeSmb();
		for (let n = 0; n < 100; n++) fake.addFile(`d${n}/f.txt`, 'x');
		let calls = 0;
		const flaky: typeof fake.runner = async (cred, cmds) => {
			if (++calls === 2) throw new SmbError('Connection to the server was lost', 'CONNECTION');
			return fake.runner(cred, cmds);
		};
		const share = new SmbShare(testCredentials({ parallelSessions: 2 }), flaky);
		await rejectsWith(share.listMany(Array.from({ length: 100 }, (_, n) => [`d${n}`]), false), 'CONNECTION');
	});

	it('falls back to one session per directory if the output cannot be split', async () => {
		const { fake, share } = setup();
		seed(fake);
		const real = fake.runner;
		let first = true;
		const broken = new SmbShare(testCredentials(), async (cred, cmds) => {
			const r = await real(cred, cmds);
			if (first && cmds.length > 2) {
				first = false;
				return { ...r, output: r.output.replace(/Current directory is /g, '') };
			}
			return r;
		});
		const res = await broken.listMany([['docs'], ['empty']], false);
		assert.deepEqual((res[0] as { name: string }[]).map((e) => e.name), ['b.txt', 'sub']);
		assert.deepEqual(res[1], []);
	});
});

describe('stat', () => {
	it('finds files, directories and the root, and returns null for missing paths', async () => {
		const { fake, share } = setup();
		seed(fake);
		const file = await share.stat(['docs', 'b.txt']);
		assert.equal(file?.isDirectory, false);
		assert.equal(file?.size, 5);
		assert.equal(file?.modified?.getTime(), FakeSmb.MTIME.getTime());
		assert.equal((await share.stat(['docs']))?.isDirectory, true);
		assert.equal((await share.stat([]))?.isDirectory, true);
		assert.equal(await share.stat(['docs', 'missing.txt']), null);
		assert.equal(await share.stat(['nodir', 'x.txt']), null);
	});

	it('is case-insensitive like SMB', async () => {
		const { fake, share } = setup();
		seed(fake);
		assert.equal((await share.stat(['DOCS', 'B.TXT']))?.name, 'b.txt');
	});

	it('copes with smbclient versions that expand bare directory names', async () => {
		const { fake, share } = setup({ expandBareDirs: true });
		seed(fake);
		const dir = await share.stat(['docs']);
		assert.equal(dir?.isDirectory, true);
		assert.equal(dir?.modified?.getTime(), FakeSmb.MTIME.getTime());
		assert.equal(await share.stat(['nope']), null);
	});

	it('returns extended info when available', async () => {
		const { fake, share } = setup();
		seed(fake);
		const info = await share.allInfo(['a.txt']);
		assert.equal(info?.altname, 'A.TXT');
		assert.equal(await share.allInfo(['missing']), null);
	});
});

describe('directories', () => {
	it('creates nested directories, is idempotent, and refuses to shadow a file', async () => {
		const { fake, share } = setup();
		fake.addFile('f.txt', 'x');
		assert.equal(await share.createDirectory(['x', 'y', 'z']), true);
		assert.ok(fake.has('x/y/z'));
		assert.equal(await share.createDirectory(['x', 'y', 'z']), false);
		await rejectsWith(share.createDirectory(['f.txt']), 'EXISTS');
	});

	it('does not try to create the base path itself', async () => {
		const { fake, share } = setup({}, ['n8n']);
		fake.addDir('n8n');
		await share.mkdirs(['n8n', 'a', 'b']);
		const cmds = fake.sessions.flat();
		assert.ok(!cmds.includes('mkdir "n8n"'));
		assert.ok(fake.has('n8n/a/b'));
	});
});

describe('upload / download', () => {
	it('uploads, creating parents only after the first attempt fails', async () => {
		const { fake, share } = setup();
		await withTempDir(async (dir) => {
			const local = join(dir, 'f');
			await writeFile(local, 'hello');
			await share.upload(local, ['new', 'deep', 'f.txt'], { overwrite: true, createParents: true });
		});
		assert.equal(fake.read('new/deep/f.txt'), 'hello');
		assert.ok(fake.sessions.length >= 3);
	});

	it('fails with NOT_FOUND when parents are missing and creation is off', async () => {
		const { share } = setup();
		await withTempDir(async (dir) => {
			const local = join(dir, 'f');
			await writeFile(local, 'x');
			await rejectsWith(share.upload(local, ['no', 'f.txt'], { overwrite: true, createParents: false }), 'NOT_FOUND');
		});
	});

	it('respects overwrite=false and replaces content when overwrite=true', async () => {
		const { fake, share } = setup();
		fake.addFile('a.txt', 'old');
		await withTempDir(async (dir) => {
			const local = join(dir, 'f');
			await writeFile(local, 'new');
			await rejectsWith(share.upload(local, ['a.txt'], { overwrite: false, createParents: true }), 'EXISTS');
			assert.equal(fake.read('a.txt'), 'old');
			await share.upload(local, ['a.txt'], { overwrite: true, createParents: true });
			assert.equal(fake.read('a.txt'), 'new');
		});
	});

	it('refuses to upload over a directory without overwrite', async () => {
		const { fake, share } = setup();
		fake.addDir('d');
		await withTempDir(async (dir) => {
			const local = join(dir, 'f');
			await writeFile(local, 'x');
			await rejectsWith(share.upload(local, ['d'], { overwrite: false, createParents: true }), 'EXISTS');
		});
	});

	it('downloads into a temp file, enforces the size cap, and rejects directories and missing files', async () => {
		const { fake, share } = setup();
		seed(fake);
		const text = await share.withDownloadedFile(['docs', 'b.txt'], 0, (local) => readFile(local, 'utf8'));
		assert.equal(text, 'bravo');
		await rejectsWith(share.withDownloadedFile(['docs', 'b.txt'], 3, async () => 'x'), 'INVALID');
		await rejectsWith(share.withDownloadedFile(['docs'], 0, async () => 'x'), 'INVALID');
		await rejectsWith(share.withDownloadedFile(['nope.txt'], 0, async () => 'x'), 'NOT_FOUND');
	});

	it('removes the temp file after reading', async () => {
		const { fake, share } = setup();
		seed(fake);
		let seen = '';
		await share.withDownloadedFile(['a.txt'], 0, async (local) => {
			seen = local;
		});
		await assert.rejects(readFile(seen));
	});
});

describe('remove', () => {
	it('removes files and empty directories', async () => {
		const { fake, share } = setup();
		seed(fake);
		assert.deepEqual(await share.remove(['a.txt'], { recursive: false, ignoreMissing: false }), { removed: true, type: 'file' });
		assert.deepEqual(await share.remove(['empty'], { recursive: false, ignoreMissing: false }), { removed: true, type: 'directory' });
		assert.ok(!fake.has('a.txt') && !fake.has('empty'));
	});

	it('refuses a non-empty directory unless recursive, then removes the whole tree', async () => {
		const { fake, share } = setup();
		seed(fake);
		await rejectsWith(share.remove(['docs'], { recursive: false, ignoreMissing: false }), 'NOT_EMPTY');
		assert.ok(fake.has('docs/sub/c.txt'));
		await share.remove(['docs'], { recursive: true, ignoreMissing: false });
		assert.deepEqual(fake.paths().filter((p) => p.startsWith('docs')), []);
		assert.ok(fake.has('a.txt'));
	});

	it('removes deeply nested trees (directories must go deepest-first)', async () => {
		const { fake, share } = setup();
		fake.addFile('deep/l1/l2/l3/f.txt', 'x');
		fake.addFile('deep/l1/g.txt', 'y');
		fake.addDir('deep/l1/l2/emptyleaf');
		fake.addFile('keep.txt', 'k');
		await share.remove(['deep'], { recursive: true, ignoreMissing: false });
		assert.deepEqual(fake.paths(), ['keep.txt']);
	});

	it('handles missing paths per ignoreMissing', async () => {
		const { share } = setup();
		await rejectsWith(share.remove(['nope'], { recursive: false, ignoreMissing: false }), 'NOT_FOUND');
		assert.deepEqual(await share.remove(['nope'], { recursive: false, ignoreMissing: true }), { removed: false, type: null });
	});
});

describe('move', () => {
	it('moves a file into a new directory, creating parents', async () => {
		const { fake, share } = setup();
		seed(fake);
		await share.move(['a.txt'], ['archive', '2026', 'a.txt'], { overwrite: false, createParents: true });
		assert.equal(fake.read('archive/2026/a.txt'), 'alpha');
		assert.ok(!fake.has('a.txt'));
	});

	it('moves a directory with its contents', async () => {
		const { fake, share } = setup();
		seed(fake);
		assert.equal((await share.move(['docs'], ['docs2'], { overwrite: false, createParents: true })).type, 'directory');
		assert.equal(fake.read('docs2/sub/c.txt'), 'charlie');
		assert.ok(!fake.has('docs'));
	});

	it('refuses to clobber unless overwrite, and only replaces files', async () => {
		const { fake, share } = setup();
		seed(fake);
		fake.addFile('b2.txt', 'other');
		await rejectsWith(share.move(['a.txt'], ['b2.txt'], { overwrite: false, createParents: true }), 'EXISTS');
		assert.equal(fake.read('b2.txt'), 'other');
		await share.move(['a.txt'], ['b2.txt'], { overwrite: true, createParents: true });
		assert.equal(fake.read('b2.txt'), 'alpha');
		await rejectsWith(share.move(['b2.txt'], ['docs'], { overwrite: true, createParents: true }), 'EXISTS');
	});

	it('allows case-only renames and rejects no-ops, missing sources, and moves into itself', async () => {
		const { fake, share } = setup();
		seed(fake);
		await share.move(['a.txt'], ['A.TXT'], { overwrite: false, createParents: false });
		assert.equal([...fake.nodes.values()].find((n) => n.name === 'A.TXT')?.data.toString(), 'alpha');
		await rejectsWith(share.move(['docs'], ['docs'], { overwrite: false, createParents: false }), 'INVALID');
		await rejectsWith(share.move(['nope'], ['x'], { overwrite: false, createParents: false }), 'NOT_FOUND');
		await rejectsWith(share.move(['docs'], ['docs', 'sub', 'docs'], { overwrite: false, createParents: false }), 'INVALID');
	});
});

describe('copy', () => {
	it('copies a file server-side', async () => {
		const { fake, share } = setup();
		seed(fake);
		const r = await share.copy(['a.txt'], ['copy', 'a.txt'], { overwrite: false, createParents: true, method: 'auto' });
		assert.deepEqual(r, { type: 'file', filesCopied: 1 });
		assert.equal(fake.read('copy/a.txt'), 'alpha');
		assert.equal(fake.read('a.txt'), 'alpha');
		assert.ok(!fake.sessions.flat().some((c) => c.startsWith('get ')));
	});

	for (const [label, options] of [
		['old smbclient without scopy', { scopyUnsupported: true }],
		['server refusing scopy', { scopyServerRefuses: true }],
	] as const) {
		it(`falls back to download+upload for ${label}`, async () => {
			const { fake, share } = setup(options);
			seed(fake);
			await share.copy(['a.txt'], ['x', 'y', 'a.txt'], { overwrite: false, createParents: true, method: 'auto' });
			assert.equal(fake.read('x/y/a.txt'), 'alpha');
			assert.ok(fake.sessions.flat().some((c) => c.startsWith('get ')));
		});
	}

	it('uses transfer directly when asked', async () => {
		const { fake, share } = setup();
		seed(fake);
		await share.copy(['a.txt'], ['t.txt'], { overwrite: false, createParents: true, method: 'transfer' });
		assert.equal(fake.read('t.txt'), 'alpha');
		assert.ok(!fake.sessions.flat().some((c) => c.startsWith('scopy ')));
	});

	for (const method of ['auto', 'transfer'] as const) {
		it(`copies a directory tree recursively (${method})`, async () => {
			const { fake, share } = setup({ scopyUnsupported: method === 'auto' });
			seed(fake);
			const r = await share.copy(['docs'], ['backup', 'docs'], { overwrite: false, createParents: true, method });
			assert.deepEqual(r, { type: 'directory', filesCopied: 2 });
			assert.equal(fake.read('backup/docs/b.txt'), 'bravo');
			assert.equal(fake.read('backup/docs/sub/c.txt'), 'charlie');
			assert.equal(fake.read('docs/sub/c.txt'), 'charlie');
		});
	}

	it('copies empty directories too', async () => {
		const { fake, share } = setup();
		seed(fake);
		fake.addDir('docs/emptyChild');
		await share.copy(['docs'], ['d2'], { overwrite: false, createParents: true, method: 'auto' });
		assert.ok(fake.has('d2/emptyChild'));
	});

	it('guards against conflicts and self-copies', async () => {
		const { fake, share } = setup();
		seed(fake);
		const o = { overwrite: false, createParents: true, method: 'auto' as const };
		await rejectsWith(share.copy(['a.txt'], ['docs', 'b.txt'], o), 'EXISTS');
		await rejectsWith(share.copy(['a.txt'], ['docs'], o), 'EXISTS');
		await rejectsWith(share.copy(['docs'], ['a.txt'], { ...o, overwrite: true }), 'EXISTS');
		await rejectsWith(share.copy(['docs'], ['empty'], o), 'EXISTS');
		await rejectsWith(share.copy(['docs'], ['docs', 'sub', 'again'], o), 'INVALID');
		await rejectsWith(share.copy(['a.txt'], ['A.TXT'], o), 'INVALID');
		await rejectsWith(share.copy(['nope'], ['x'], o), 'NOT_FOUND');
	});

	it('overwrites files and merges into directories when asked', async () => {
		const { fake, share } = setup();
		seed(fake);
		await share.copy(['a.txt'], ['docs', 'b.txt'], { overwrite: true, createParents: true, method: 'auto' });
		assert.equal(fake.read('docs/b.txt'), 'alpha');
		fake.addFile('dst/keep.txt', 'keep');
		await share.copy(['docs'], ['dst'], { overwrite: true, createParents: true, method: 'auto' });
		assert.equal(fake.read('dst/keep.txt'), 'keep');
		assert.equal(fake.read('dst/sub/c.txt'), 'charlie');
	});

	// Real Samba's scopy refuses to replace an existing file, so with Overwrite on the default
	// ("auto") method has to fall back to download + upload.
	it('replaces an existing file with the default method when overwrite is on', async () => {
		const { fake, share } = setup();
		fake.addFile('src.txt', 'NEW');
		fake.addFile('dst.txt', 'OLD');
		await share.copy(['src.txt'], ['dst.txt'], { overwrite: true, createParents: true, method: 'auto' });
		assert.equal(fake.read('dst.txt'), 'NEW');
		assert.equal(fake.read('src.txt'), 'NEW');
	});

	it('merges a directory onto an existing one, replacing files that exist on both sides', async () => {
		const { fake, share } = setup();
		fake.addFile('A/one.txt', 'A1-new');
		fake.addFile('A/two.txt', 'A2-new');
		fake.addFile('B/one.txt', 'B1-old');
		fake.addFile('B/three.txt', 'B3-keep');
		const r = await share.copy(['A'], ['B'], { overwrite: true, createParents: true, method: 'auto' });
		assert.equal(r.filesCopied, 2);
		assert.equal(fake.read('B/one.txt'), 'A1-new');
		assert.equal(fake.read('B/two.txt'), 'A2-new');
		assert.equal(fake.read('B/three.txt'), 'B3-keep');
	});

	it('still reports a collision from the server-side copy when overwrite is off', async () => {
		const { fake, share } = setup();
		fake.addFile('src.txt', 'NEW');
		fake.addFile('dst.txt', 'OLD');
		// The node's own existence check normally catches this first; force the race where the
		// file appears after that check by pointing the runner straight at scopy.
		const out = await fake.runner(testCredentials(), ['scopy "src.txt" "dst.txt"']);
		assert.match(out.output, /NT_STATUS_OBJECT_NAME_COLLISION/);
		assert.equal(fake.read('dst.txt'), 'OLD');
	});
});

describe('command safety', () => {
	it('never sends a command containing ";" even for awkward but legal names', async () => {
		const { fake, share } = setup();
		fake.addFile("it's a file (1) & more.txt", 'x');
		fake.addFile('Zoë – Über #1.txt', 'y');
		const all = await share.list([], false);
		assert.equal(all.length, 2);
		await share.copy(['Zoë – Über #1.txt'], ['copy of Zoë.txt'], { overwrite: false, createParents: true, method: 'auto' });
		await share.remove(["it's a file (1) & more.txt"], { recursive: false, ignoreMissing: false });
		for (const cmd of fake.sessions.flat()) assert.ok(!cmd.includes(';'), cmd);
	});

	it('rejects injection attempts before anything reaches smbclient', () => {
		const { fake, share } = setup();
		for (const evil of ['a"; !id; "', 'x;del *', '*', '../../etc/passwd', 'dir/*.txt']) {
			assert.throws(() => share.resolve(evil), SmbPathError, evil);
		}
		assert.equal(fake.sessions.length, 0);
	});
});
