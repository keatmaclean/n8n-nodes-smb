import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	buildCommand,
	globToRegExp,
	samePath,
	SmbPathError,
	splitPath,
	startsWithPath,
} from '../nodes/Smb/pathUtils';

describe('splitPath', () => {
	it('normalises separators, empty and dot segments', () => {
		assert.deepEqual(splitPath('a/b\\c//./d/'), ['a', 'b', 'c', 'd']);
		assert.deepEqual(splitPath(''), []);
		assert.deepEqual(splitPath('/'), []);
	});

	it('keeps spaces and unicode', () => {
		assert.deepEqual(splitPath('My Docs/Résumé 2026.pdf'), ['My Docs', 'Résumé 2026.pdf']);
	});

	it('rejects parent traversal in every position', () => {
		for (const p of ['..', '../x', 'a/../b', 'a/..', '..\\x']) {
			assert.throws(() => splitPath(p), SmbPathError, p);
		}
	});

	it('rejects characters that could inject or widen smbclient commands', () => {
		const attacks = [
			'x"; !rm -rf /; "',
			'x; del *',
			'a;b',
			'a"b',
			'*.txt',
			'dir/*',
			'a?b',
			'a<b',
			'a>b',
			'a|b',
			'file.txt:stream',
			'a\nb',
			'a\rb',
			'a\u0000b',
		];
		for (const p of attacks) {
			assert.throws(() => splitPath(p), SmbPathError, JSON.stringify(p));
		}
	});

	it('rejects non-strings', () => {
		assert.throws(() => splitPath(undefined), SmbPathError);
		assert.throws(() => splitPath(42), SmbPathError);
	});
});

describe('buildCommand', () => {
	it('quotes every argument', () => {
		assert.equal(buildCommand('ls', 'a b\\*'), 'ls "a b\\*"');
		assert.equal(buildCommand('rename', 'a', 'b c'), 'rename "a" "b c"');
	});

	it('refuses arguments that could break out of quoting', () => {
		assert.throws(() => buildCommand('get', 'a;b', '/tmp/x'), SmbPathError);
		assert.throws(() => buildCommand('get', 'a"b', '/tmp/x'), SmbPathError);
		assert.throws(() => buildCommand('get', 'a\nb', '/tmp/x'), SmbPathError);
		assert.throws(() => buildCommand('ls', ''), SmbPathError);
	});

	it('refuses verbs outside the allowlist', () => {
		assert.throws(() => buildCommand('!sh' as never, 'x'), SmbPathError);
		assert.throws(() => buildCommand('deltree' as never, 'x'), SmbPathError);
	});
});

describe('globToRegExp', () => {
	it('matches names case-insensitively by default', () => {
		const re = globToRegExp('*.csv', false);
		assert.ok(re.test('report.csv'));
		assert.ok(re.test('REPORT.CSV'));
		assert.ok(!re.test('report.csv.bak'));
		assert.ok(!re.test('report.txt'));
	});

	it('supports ? and treats regex metacharacters literally', () => {
		assert.ok(globToRegExp('file?.txt', false).test('file1.txt'));
		assert.ok(!globToRegExp('file?.txt', false).test('file12.txt'));
		assert.ok(globToRegExp('a+b(1).txt', false).test('a+b(1).txt'));
		assert.ok(!globToRegExp('a.txt', false).test('abtxt'));
	});

	it('in path mode, * stops at / and ** crosses it', () => {
		assert.ok(globToRegExp('*/x.txt', true).test('a/x.txt'));
		assert.ok(!globToRegExp('*/x.txt', true).test('a/b/x.txt'));
		assert.ok(globToRegExp('**/x.txt', true).test('a/b/x.txt'));
	});

	it('honours case sensitivity flag', () => {
		assert.ok(!globToRegExp('*.CSV', false, '').test('a.csv'));
	});
});

describe('path comparison', () => {
	it('is case-insensitive', () => {
		assert.ok(samePath(['A', 'b'], ['a', 'B']));
		assert.ok(!samePath(['A', 'b'], ['a', 'B'], true));
		assert.ok(startsWithPath(['Docs', 'x', 'y'], ['docs', 'X']));
		assert.ok(!startsWithPath(['docs'], ['docs', 'x']));
	});
});
