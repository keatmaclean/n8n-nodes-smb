import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hasCommandNotFound, listStatuses, parseAllInfo, parseLs } from '../nodes/Smb/parse';

// Mirrors smbclient's "  %-30s%7s %8.0f  %s" layout.
function line(name: string, attr: string, size: number, date: string): string {
	return `  ${name.padEnd(30)}${attr.padStart(7)} ${String(size).padStart(8)}  ${date}`;
}

const FLAT = [
	line('.', 'D', 0, 'Mon Jan 15 09:30:05 2024'),
	line('..', 'D', 0, 'Mon Jan 15 09:30:05 2024'),
	line('Quarterly report final.xlsx', 'A', 48213, 'Tue Feb  6 14:02:11 2024'),
	line('archive', 'D', 0, 'Wed Jan 10 08:00:00 2024'),
	line('hidden.txt', 'AH', 12, 'Thu Jan  4 01:02:03 2024'),
	line('a very long file name that exceeds the column width.log', 'A', 7, 'Fri Mar  1 00:00:00 2024'),
	'',
	'\t\t12345 blocks of size 4096. 6789 blocks available',
].join('\n');

describe('parseLs', () => {
	it('parses names with spaces, sizes, attributes and dates', () => {
		const entries = parseLs(FLAT, ['reports']);
		assert.deepEqual(
			entries.map((e) => e.name),
			[
				'Quarterly report final.xlsx',
				'archive',
				'hidden.txt',
				'a very long file name that exceeds the column width.log',
			],
		);
		const [report, archive, hidden] = entries;
		assert.equal(report.size, 48213);
		assert.equal(report.isDirectory, false);
		assert.equal(report.modified?.getTime(), new Date(2024, 1, 6, 14, 2, 11).getTime());
		assert.equal(archive.isDirectory, true);
		assert.equal(hidden.attributes, 'AH');
		assert.deepEqual(report.parent, ['reports']);
	});

	it('skips . and .. unless asked', () => {
		assert.equal(parseLs(FLAT, []).some((e) => e.name === '.'), false);
		assert.equal(parseLs(FLAT, [], { includeDots: true }).filter((e) => e.name === '.').length, 1);
	});

	it('tracks directory headers in recursive output', () => {
		const out = [
			line('top.txt', 'A', 1, 'Mon Jan 15 09:30:05 2024'),
			line('sub', 'D', 0, 'Mon Jan 15 09:30:05 2024'),
			'',
			'\\sub',
			line('.', 'D', 0, 'Mon Jan 15 09:30:05 2024'),
			line('..', 'D', 0, 'Mon Jan 15 09:30:05 2024'),
			line('inner.txt', 'A', 2, 'Mon Jan 15 09:30:05 2024'),
			line('deep', 'D', 0, 'Mon Jan 15 09:30:05 2024'),
			'',
			'\\sub\\deep',
			line('leaf.txt', 'A', 3, 'Mon Jan 15 09:30:05 2024'),
		].join('\n');
		const entries = parseLs(out, []);
		const byName = Object.fromEntries(entries.map((e) => [e.name, e.parent.join('/')]));
		assert.deepEqual(byName, { 'top.txt': '', sub: '', 'inner.txt': 'sub', deep: 'sub', 'leaf.txt': 'sub/deep' });
	});

	it('ignores lines it does not understand', () => {
		assert.deepEqual(parseLs('garbage\n\n  not an entry\n', []), []);
	});
});

describe('listStatuses', () => {
	it('finds statuses once, in order', () => {
		const out = 'NT_STATUS_NO_SUCH_FILE listing \\x\\*\nNT_STATUS_NO_SUCH_FILE again\nNT_STATUS_ACCESS_DENIED x\n';
		assert.deepEqual(listStatuses(out), ['NT_STATUS_NO_SUCH_FILE', 'NT_STATUS_ACCESS_DENIED']);
	});

	it('is not fooled by a file named like a status code', () => {
		const out = [line('NT_STATUS_ACCESS_DENIED.txt', 'A', 1, 'Mon Jan 15 09:30:05 2024'), '\\NT_STATUS_X'].join('\n');
		assert.deepEqual(listStatuses(out), []);
	});

	it('returns nothing for clean output', () => {
		assert.deepEqual(listStatuses(FLAT), []);
	});
});

describe('misc parsers', () => {
	it('detects an unknown command', () => {
		assert.ok(hasCommandNotFound('scopy: command not found\n', 'scopy'));
		assert.ok(!hasCommandNotFound('ok', 'scopy'));
	});

	it('parses allinfo key/value lines and joins repeats', () => {
		const info = parseAllInfo(
			'altname: REPORT~1.XLS\nattributes: A (20)\nstream: [::$DATA], 10 bytes\nstream: [:x:$DATA], 5 bytes\n',
		);
		assert.equal(info.altname, 'REPORT~1.XLS');
		assert.equal(info.attributes, 'A (20)');
		assert.equal(info.stream, '[::$DATA], 10 bytes; [:x:$DATA], 5 bytes');
	});
});
