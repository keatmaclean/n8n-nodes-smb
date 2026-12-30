import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type {
	IBinaryData,
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IDataObject,
	IExecuteFunctions,
	INodeCredentialTestResult,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';

import { globToRegExp, SmbPathError, splitPath } from './pathUtils';
import { SmbError, validateCredentials, withTempDir } from './smbClient';
import { SmbShare } from './smbShare';
import type { CopyMethod, EntryInfo } from './smbShare';

// ---------------------------------------------------------------------------
// Parameter definitions
// ---------------------------------------------------------------------------

/** Data source fields reused by Write and Create (file). */
function contentFields(show: Record<string, string[]>, defaultSource: 'binary' | 'text'): INodeProperties[] {
	return [
		{
			displayName: 'Data Source',
			name: 'dataSource',
			type: 'options',
			options: [
				{ name: 'Binary File', value: 'binary' },
				{ name: 'Text', value: 'text' },
			],
			default: defaultSource,
			displayOptions: { show },
		},
		{
			displayName: 'Input Binary Field',
			name: 'binaryPropertyName',
			type: 'string',
			default: 'data',
			required: true,
			description: 'Name of the binary property on the incoming item that holds the file',
			displayOptions: { show: { ...show, dataSource: ['binary'] } },
		},
		{
			displayName: 'Text Content',
			name: 'textContent',
			type: 'string',
			typeOptions: { rows: 4 },
			default: '',
			description: 'Written as UTF-8. Leave empty to create an empty file',
			displayOptions: { show: { ...show, dataSource: ['text'] } },
		},
	];
}

const properties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		default: 'list',
		options: [
			{ name: 'Copy', value: 'copy', action: 'Copy a file or directory', description: 'Copy a file or a whole directory tree' },
			{ name: 'Create', value: 'create', action: 'Create a directory or file', description: 'Create a directory (with parents) or a new file' },
			{ name: 'Exists', value: 'exists', action: 'Check whether a path exists', description: 'Check whether a file or directory exists' },
			{ name: 'List', value: 'list', action: 'List a directory', description: 'List the contents of a directory' },
			{ name: 'Metadata', value: 'metadata', action: 'Get metadata', description: 'Get size, type, attributes and modification time' },
			{ name: 'Move', value: 'move', action: 'Move a file or directory', description: 'Move or rename within the share' },
			{ name: 'Read', value: 'read', action: 'Read a file', description: 'Download a file as binary data or text' },
			{ name: 'Remove', value: 'remove', action: 'Remove a file or directory', description: 'Delete a file or directory' },
			{ name: 'Rename', value: 'rename', action: 'Rename a file or directory', description: 'Change the name of a file or directory in place' },
			{ name: 'Search', value: 'search', action: 'Search for files', description: 'Recursively find files and directories by pattern' },
			{ name: 'Write', value: 'write', action: 'Write a file', description: 'Upload binary data or text to a file path' },
		],
	},

	// -- single path ----------------------------------------------------------
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		default: '',
		required: true,
		placeholder: 'reports/2026/summary.csv',
		description:
			"Path inside the credential's base path. Both / and \\ are accepted. Characters \" * ? < > | ; : are not allowed",
		displayOptions: {
			show: { operation: ['create', 'exists', 'metadata', 'read', 'remove', 'rename', 'write'] },
		},
	},
	{
		displayName: 'New Name',
		name: 'newName',
		type: 'string',
		default: '',
		required: true,
		description: 'New name only (no folders). Use Move to change directory',
		displayOptions: { show: { operation: ['rename'] } },
	},

	// -- source / destination ---------------------------------------------------
	{
		displayName: 'Source Path',
		name: 'sourcePath',
		type: 'string',
		default: '',
		required: true,
		displayOptions: { show: { operation: ['copy', 'move'] } },
	},
	{
		displayName: 'Destination Path',
		name: 'destinationPath',
		type: 'string',
		default: '',
		required: true,
		description: 'Full target path, including the new file or directory name',
		displayOptions: { show: { operation: ['copy', 'move'] } },
	},
	{
		displayName: 'Overwrite',
		name: 'overwrite',
		type: 'boolean',
		default: false,
		description:
			'Whether to replace an existing destination file. Copying a directory merges into an existing one. Moving only replaces files',
		displayOptions: { show: { operation: ['copy', 'move'] } },
	},
	{
		displayName: 'Create Parent Directories',
		name: 'createParentDirectories',
		type: 'boolean',
		default: true,
		displayOptions: { show: { operation: ['copy', 'move'] } },
	},
	{
		displayName: 'Copy Method',
		name: 'copyMethod',
		type: 'options',
		default: 'auto',
		options: [
			{
				name: 'Server-Side, Fall Back to Transfer',
				value: 'auto',
				description: 'Use smbclient scopy and fall back to download and upload if the server or Samba version does not support it',
			},
			{
				name: 'Download and Upload',
				value: 'transfer',
				description: 'Always route the data through n8n. Slower, but works everywhere',
			},
		],
		displayOptions: { show: { operation: ['copy'] } },
	},

	// -- create -----------------------------------------------------------------
	{
		displayName: 'Type',
		name: 'createType',
		type: 'options',
		default: 'directory',
		options: [
			{ name: 'Directory', value: 'directory', description: 'Create the directory and any missing parents. Succeeds if it already exists' },
			{ name: 'File', value: 'file', description: 'Create a new file. Fails if it already exists' },
		],
		displayOptions: { show: { operation: ['create'] } },
	},
	...contentFields({ operation: ['create'], createType: ['file'] }, 'text'),
	{
		displayName: 'Create Parent Directories',
		name: 'createParentDirectories',
		type: 'boolean',
		default: true,
		displayOptions: { show: { operation: ['create'], createType: ['file'] } },
	},

	// -- write ------------------------------------------------------------------
	...contentFields({ operation: ['write'] }, 'binary'),
	{
		displayName: 'Overwrite',
		name: 'overwrite',
		type: 'boolean',
		default: true,
		description: 'Whether to replace the file if it already exists. When off, the operation fails instead',
		displayOptions: { show: { operation: ['write'] } },
	},
	{
		displayName: 'Create Parent Directories',
		name: 'createParentDirectories',
		type: 'boolean',
		default: true,
		displayOptions: { show: { operation: ['write'] } },
	},

	// -- read -------------------------------------------------------------------
	{
		displayName: 'Read As',
		name: 'readAs',
		type: 'options',
		default: 'binary',
		options: [
			{ name: 'Binary File', value: 'binary' },
			{ name: 'Text (UTF-8)', value: 'text' },
		],
		displayOptions: { show: { operation: ['read'] } },
	},
	{
		displayName: 'Put Output File in Field',
		name: 'binaryPropertyName',
		type: 'string',
		default: 'data',
		required: true,
		description: 'Name of the binary property that will hold the downloaded file',
		displayOptions: { show: { operation: ['read'], readAs: ['binary'] } },
	},
	{
		displayName: 'Maximum File Size (MB)',
		name: 'maxFileSizeMb',
		type: 'number',
		default: 100,
		typeOptions: { minValue: 0 },
		description: 'Refuse to download larger files. 0 disables the limit',
		displayOptions: { show: { operation: ['read'] } },
	},

	// -- remove -----------------------------------------------------------------
	{
		displayName: 'Recursive',
		name: 'recursive',
		type: 'boolean',
		default: false,
		description:
			'Whether to delete a non-empty directory and everything in it. This is not atomic: a failure part-way leaves a partly deleted tree',
		displayOptions: { show: { operation: ['remove'] } },
	},
	{
		displayName: 'Ignore if Missing',
		name: 'ignoreMissing',
		type: 'boolean',
		default: false,
		displayOptions: { show: { operation: ['remove'] } },
	},

	// -- metadata ---------------------------------------------------------------
	{
		displayName: 'Include Extended Info',
		name: 'extendedInfo',
		type: 'boolean',
		default: false,
		description:
			'Whether to also run smbclient allinfo and return its raw fields (creation time, short name, streams). The format depends on the Samba version',
		displayOptions: { show: { operation: ['metadata'] } },
	},

	// -- list / search ----------------------------------------------------------
	{
		displayName: 'Directory',
		name: 'directoryPath',
		type: 'string',
		default: '',
		placeholder: 'reports',
		description: 'Directory to list or search. Empty means the base path',
		displayOptions: { show: { operation: ['list', 'search'] } },
	},
	{
		displayName: 'Recursive',
		name: 'recursive',
		type: 'boolean',
		default: false,
		description: 'Whether to include everything in subdirectories',
		displayOptions: { show: { operation: ['list'] } },
	},
	{
		displayName: 'Pattern',
		name: 'pattern',
		type: 'string',
		default: '',
		required: true,
		placeholder: '*.csv',
		displayOptions: { show: { operation: ['search'] } },
	},
	{
		displayName: 'Pattern Type',
		name: 'patternType',
		type: 'options',
		default: 'glob',
		options: [
			{ name: 'Glob', value: 'glob', description: '* matches any characters, ? matches one. With Match On = Path, ** crosses folders' },
			{ name: 'Regular Expression', value: 'regex', description: 'JavaScript regular expression, for example \\.csv$' },
		],
		displayOptions: { show: { operation: ['search'] } },
	},
	{
		displayName: 'Match On',
		name: 'matchOn',
		type: 'options',
		default: 'name',
		options: [
			{ name: 'Name', value: 'name', description: 'Only the file or directory name' },
			{ name: 'Path', value: 'path', description: 'The path relative to the search directory, using /' },
		],
		displayOptions: { show: { operation: ['search'] } },
	},
	{
		displayName: 'Case Sensitive',
		name: 'caseSensitive',
		type: 'boolean',
		default: false,
		displayOptions: { show: { operation: ['search'] } },
	},
	{
		displayName: 'Entry Type',
		name: 'entryType',
		type: 'options',
		default: 'all',
		options: [
			{ name: 'Files and Directories', value: 'all' },
			{ name: 'Files Only', value: 'file' },
			{ name: 'Directories Only', value: 'directory' },
		],
		displayOptions: { show: { operation: ['list', 'search'] } },
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { operation: ['list', 'search'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1 },
		description: 'Max number of results to return',
		displayOptions: { show: { operation: ['list', 'search'], returnAll: [false] } },
	},

	// -- all operations ---------------------------------------------------------
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		options: [
			{
				displayName: 'Include Input Fields',
				name: 'includeInputFields',
				type: 'boolean',
				default: false,
				description:
					'Whether to keep the fields and binary data of the incoming item on every output item, with the SMB result added. If an SMB result field has the same name as an input field, the SMB value is used',
			},
			{
				displayName: 'Leading Slash on Output Paths',
				name: 'includeLeadingSlash',
				type: 'boolean',
				default: false,
				description:
					'Whether paths in the output start with "/", for example "/reports/a.csv" instead of "reports/a.csv". This only changes how results are shown, not which path is used',
			},
		],
	},
];

/** The settings in the node's "Options" collection. Anything not added to the collection is off. */
interface SmbOptions {
	includeInputFields: boolean;
	includeLeadingSlash: boolean;
}

function readOptions(ctx: IExecuteFunctions, i: number): SmbOptions {
	const raw = (ctx.getNodeParameter('options', i, {}) ?? {}) as Partial<SmbOptions>;
	return { includeInputFields: raw.includeInputFields === true, includeLeadingSlash: raw.includeLeadingSlash === true };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Formats a path for the node's output. With the leading-slash option on, every path starts with
 * "/" and the root of the base path is "/".
 */
function outputPath(share: SmbShare, leadingSlash: boolean, segments: readonly string[]): string {
	const shown = share.display(segments);
	return leadingSlash ? `/${shown}` : shown;
}

function entryToJson(share: SmbShare, e: EntryInfo, leadingSlash = false): IDataObject {
	return {
		name: e.name,
		path: outputPath(share, leadingSlash, e.path),
		parentPath: outputPath(share, leadingSlash, e.path.slice(0, -1)),
		type: e.isDirectory ? 'directory' : 'file',
		isDirectory: e.isDirectory,
		size: e.size,
		attributes: e.attributes,
		modified: e.modified ? e.modified.toISOString() : null,
	};
}

function filterByType(entries: EntryInfo[], entryType: string): EntryInfo[] {
	if (entryType === 'file') return entries.filter((e) => !e.isDirectory);
	if (entryType === 'directory') return entries.filter((e) => e.isDirectory);
	return entries;
}

function applyLimit(ctx: IExecuteFunctions, i: number, entries: EntryInfo[]): EntryInfo[] {
	if (ctx.getNodeParameter('returnAll', i, false) as boolean) return entries;
	return entries.slice(0, ctx.getNodeParameter('limit', i, 50) as number);
}

async function readContent(ctx: IExecuteFunctions, i: number): Promise<Buffer> {
	const source = ctx.getNodeParameter('dataSource', i, 'binary') as string;
	if (source === 'text') {
		return Buffer.from(ctx.getNodeParameter('textContent', i, '') as string, 'utf8');
	}
	const prop = ctx.getNodeParameter('binaryPropertyName', i, 'data') as string;
	ctx.helpers.assertBinaryData(i, prop);
	return await ctx.helpers.getBinaryDataBuffer(i, prop);
}

async function uploadBuffer(
	share: SmbShare,
	buffer: Buffer,
	path: string[],
	options: { overwrite: boolean; createParents: boolean },
): Promise<void> {
	await withTempDir(async (dir) => {
		const local = join(dir, 'upload');
		await writeFile(local, buffer, { mode: 0o600 });
		await share.upload(local, path, options);
	});
}

export function describeError(error: unknown, secrets: string[]): string {
	let message: string;
	if (error instanceof SmbError) {
		message = error.message;
		if (process.env.N8N_SMB_DEBUG === 'true' && error.detail) message += ` [${error.detail}]`;
	} else if (error instanceof SmbPathError || error instanceof NodeOperationError) {
		message = error.message;
	} else if (error instanceof Error) {
		message = `Unexpected error: ${error.message}`;
	} else {
		message = 'Unexpected error';
	}
	for (const secret of secrets) {
		if (secret) message = message.split(secret).join('***');
	}
	return message;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export async function runOperation(
	ctx: IExecuteFunctions,
	share: SmbShare,
	operation: string,
	i: number,
): Promise<INodeExecutionData[]> {
	const paired = { item: i };
	const str = (name: string, fallback = ''): string => ctx.getNodeParameter(name, i, fallback) as string;
	const bool = (name: string, fallback = false): boolean => ctx.getNodeParameter(name, i, fallback) as boolean;
	const num = (name: string, fallback = 0): number => ctx.getNodeParameter(name, i, fallback) as number;
	const slash = readOptions(ctx, i).includeLeadingSlash;
	const shown = (segments: readonly string[]): string => outputPath(share, slash, segments);

	switch (operation) {
		case 'list': {
			const dir = share.resolve(str('directoryPath', ''), { allowEmpty: true, label: 'Directory' });
			const entries = applyLimit(
				ctx,
				i,
				filterByType(await share.list(dir, bool('recursive', false)), str('entryType', 'all')),
			);
			return entries.map((e) => ({ json: entryToJson(share, e, slash), pairedItem: paired }));
		}

		case 'search': {
			const dir = share.resolve(str('directoryPath', ''), { allowEmpty: true, label: 'Directory' });
			const pattern = str('pattern');
			if (pattern === '') throw new SmbPathError('Pattern must not be empty');
			const matchOnPath = str('matchOn', 'name') === 'path';
			const flags = bool('caseSensitive', false) ? '' : 'i';
			let regex: RegExp;
			try {
				regex =
					str('patternType', 'glob') === 'regex'
						? new RegExp(pattern, flags)
						: globToRegExp(pattern, matchOnPath, flags);
			} catch (e) {
				throw new SmbPathError(`Invalid pattern: ${(e as Error).message}`);
			}
			const all = await share.list(dir, true);
			const matches = all.filter((e) =>
				regex.test(matchOnPath ? e.path.slice(dir.length).join('/') : e.name),
			);
			const entries = applyLimit(ctx, i, filterByType(matches, str('entryType', 'all')));
			return entries.map((e) => ({ json: entryToJson(share, e, slash), pairedItem: paired }));
		}

		case 'exists': {
			const path = share.resolve(str('path'));
			const entry = await share.stat(path);
			return [
				{
					json: {
						path: shown(path),
						exists: entry !== null,
						type: entry ? (entry.isDirectory ? 'directory' : 'file') : null,
					},
					pairedItem: paired,
				},
			];
		}

		case 'metadata': {
			const path = share.resolve(str('path'));
			const entry = await share.stat(path);
			if (!entry) throw new SmbError('File or directory not found', 'NOT_FOUND');
			const json = entryToJson(share, entry, slash);
			if (bool('extendedInfo', false)) json.extended = await share.allInfo(path);
			return [{ json, pairedItem: paired }];
		}

		case 'read': {
			const path = share.resolve(str('path'));
			const maxBytes = Math.round(num('maxFileSizeMb', 100) * 1024 * 1024);
			return await share.withDownloadedFile(path, maxBytes, async (local, entry) => {
				const json = entryToJson(share, entry, slash);
				if (str('readAs', 'binary') === 'text') {
					json.content = await readFile(local, 'utf8');
					return [{ json, pairedItem: paired }];
				}
				const binary = await ctx.helpers.prepareBinaryData(createReadStream(local), entry.name);
				return [{ json, binary: { [str('binaryPropertyName', 'data')]: binary }, pairedItem: paired }];
			});
		}

		case 'write': {
			const path = share.resolve(str('path'));
			const buffer = await readContent(ctx, i);
			await uploadBuffer(share, buffer, path, {
				overwrite: bool('overwrite', true),
				createParents: bool('createParentDirectories', true),
			});
			return [
				{
					json: { path: shown(path), size: buffer.length, success: true },
					pairedItem: paired,
				},
			];
		}

		case 'create': {
			const path = share.resolve(str('path'));
			if (str('createType', 'directory') === 'directory') {
				const created = await share.createDirectory(path);
				return [{ json: { path: shown(path), type: 'directory', created }, pairedItem: paired }];
			}
			const buffer = await readContent(ctx, i);
			await uploadBuffer(share, buffer, path, {
				overwrite: false,
				createParents: bool('createParentDirectories', true),
			});
			return [
				{
					json: { path: shown(path), type: 'file', created: true, size: buffer.length },
					pairedItem: paired,
				},
			];
		}

		case 'remove': {
			const path = share.resolve(str('path'));
			const result = await share.remove(path, {
				recursive: bool('recursive', false),
				ignoreMissing: bool('ignoreMissing', false),
			});
			return [
				{
					json: { path: shown(path), removed: result.removed, type: result.type },
					pairedItem: paired,
				},
			];
		}

		case 'move':
		case 'rename': {
			const src = share.resolve(str(operation === 'rename' ? 'path' : 'sourcePath'), {
				label: operation === 'rename' ? 'Path' : 'Source path',
			});
			let dst: string[];
			if (operation === 'rename') {
				const parts = splitPath(str('newName'), 'New name');
				if (parts.length !== 1) {
					throw new SmbPathError('New name must be a single file or folder name, not a path');
				}
				dst = [...src.slice(0, -1), parts[0]];
			} else {
				dst = share.resolve(str('destinationPath'), { label: 'Destination path' });
			}
			const result = await share.move(src, dst, {
				overwrite: operation === 'move' ? bool('overwrite', false) : false,
				createParents: operation === 'move' ? bool('createParentDirectories', true) : false,
			});
			return [
				{
					json: {
						source: shown(src),
						destination: shown(dst),
						type: result.type,
						success: true,
					},
					pairedItem: paired,
				},
			];
		}

		case 'copy': {
			const src = share.resolve(str('sourcePath'), { label: 'Source path' });
			const dst = share.resolve(str('destinationPath'), { label: 'Destination path' });
			const result = await share.copy(src, dst, {
				overwrite: bool('overwrite', false),
				createParents: bool('createParentDirectories', true),
				method: str('copyMethod', 'auto') as CopyMethod,
			});
			return [
				{
					json: {
						source: shown(src),
						destination: shown(dst),
						type: result.type,
						filesCopied: result.filesCopied,
						success: true,
					},
					pairedItem: paired,
				},
			];
		}

		default:
			throw new SmbPathError(`Unknown operation: ${operation}`);
	}
}

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

export class Smb implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SMB',
		name: 'smb',
		icon: 'file:smb.svg',
		group: ['input'],
		version: 1,
		subtitle: '={{ $parameter["operation"] }}',
		description: 'Manage files and folders on an SMB/CIFS share using smbclient and an n8n credential',
		defaults: { name: 'SMB' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		// Deliberately NOT usableAsTool: this node can delete and overwrite files.
		// Add `usableAsTool: true` (and set N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE=true)
		// only if you want AI agents to call it.
		credentials: [{ name: 'smbApi', required: true, testedBy: 'smbConnectionTest' }],
		properties,
	};

	methods = {
		credentialTest: {
			async smbConnectionTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				try {
					const cred = validateCredentials((credential.data ?? {}) as Record<string, unknown>);
					const share = new SmbShare(cred);
					await share.list(cred.baseSegments, false);
					return { status: 'OK', message: 'Connection successful' };
				} catch (error) {
					return { status: 'Error', message: describeError(error, []) };
				}
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		let share: SmbShare;
		let password = '';
		try {
			const raw = (await this.getCredentials('smbApi')) as Record<string, unknown>;
			password = typeof raw.password === 'string' ? raw.password : '';
			share = new SmbShare(validateCredentials(raw));
		} catch (error) {
			throw new NodeOperationError(this.getNode(), describeError(error, [password]));
		}
		return await executeItems(this, share, password);
	}
}

/**
 * Adds the incoming item's fields (and binary data) to an output item. Fields of the SMB result win
 * when both have the same name. Values are copied, so changing an output item later cannot change
 * the input item or a sibling output item.
 */
export function mergeInput(input: INodeExecutionData, out: INodeExecutionData): INodeExecutionData {
	const merged: INodeExecutionData = {
		json: { ...structuredClone(input.json), ...out.json },
		pairedItem: out.pairedItem,
	};
	const binary: Record<string, IBinaryData> = {};
	for (const source of [input.binary ?? {}, out.binary ?? {}]) {
		for (const [name, data] of Object.entries(source)) binary[name] = { ...data };
	}
	if (Object.keys(binary).length > 0) merged.binary = binary;
	return merged;
}

/**
 * Runs the selected operation over every input item. Kept separate from `execute` so it can be
 * tested with a fake share.
 */
export async function executeItems(
	ctx: IExecuteFunctions,
	share: SmbShare,
	password: string,
): Promise<INodeExecutionData[][]> {
	const items = ctx.getInputData();
	const operation = ctx.getNodeParameter('operation', 0) as string;

	/**
	 * Applies the "Include Input Fields" option of input item `i` to its output items. When the
	 * operation produced nothing for this item (an empty folder, a search with no match), the incoming
	 * item is passed on unchanged, so no input item is ever lost.
	 */
	const withInput = (i: number, out: INodeExecutionData[]): INodeExecutionData[] => {
		if (!readOptions(ctx, i).includeInputFields) return out;
		if (out.length === 0) return [mergeInput(items[i], { json: {}, pairedItem: { item: i } })];
		return out.map((o) => mergeInput(items[i], o));
	};

	const returnData: INodeExecutionData[] = [];

	// List over many items: one smbclient session for all of them instead of one each.
	// Each smbclient process pays for connect + negotiate + login, which dominates for small directories.
	if (operation === 'list' && items.length > 1) {
		const dirs: Array<string[] | null> = [];
		const errors: Array<string | null> = [];
		for (let i = 0; i < items.length; i++) {
			try {
				const dir = share.resolve(ctx.getNodeParameter('directoryPath', i, '') as string, {
					allowEmpty: true,
					label: 'Directory',
				});
				dirs.push(dir);
				errors.push(null);
			} catch (error) {
				dirs.push(null);
				errors.push(describeError(error, [password]));
			}
		}
		// Items are batched by their `recursive` setting (normally all the same).
		const results: Array<EntryInfo[] | SmbError | null> = items.map(() => null);
		for (const recursive of [false, true]) {
			const idx = items
				.map((_, i) => i)
				.filter((i) => dirs[i] !== null && (ctx.getNodeParameter('recursive', i, false) as boolean) === recursive);
			if (idx.length === 0) continue;
			let batch: Array<EntryInfo[] | SmbError>;
			try {
				batch = await share.listMany(
					idx.map((i) => dirs[i] as string[]),
					recursive,
				);
			} catch (error) {
				throw new NodeOperationError(ctx.getNode(), describeError(error, [password]));
			}
			idx.forEach((i, n) => (results[i] = batch[n]));
		}
		for (let i = 0; i < items.length; i++) {
			const r = results[i];
			const failure = errors[i] ?? (r instanceof SmbError ? describeError(r, [password]) : null);
			if (failure !== null) {
				if (ctx.continueOnFail()) {
					returnData.push(...withInput(i, [{ json: { error: failure }, pairedItem: { item: i } }]));
					continue;
				}
				throw new NodeOperationError(ctx.getNode(), failure, { itemIndex: i });
			}
			const entries = applyLimit(
				ctx,
				i,
				filterByType(r as EntryInfo[], ctx.getNodeParameter('entryType', i, 'all') as string),
			);
			const slash = readOptions(ctx, i).includeLeadingSlash;
			returnData.push(
				...withInput(
					i,
					entries.map((e) => ({ json: entryToJson(share, e, slash), pairedItem: { item: i } })),
				),
			);
		}
		return [returnData];
	}

	for (let i = 0; i < items.length; i++) {
		try {
			returnData.push(...withInput(i, await runOperation(ctx, share, operation, i)));
		} catch (error) {
			const message = describeError(error, [password]);
			if (ctx.continueOnFail()) {
				returnData.push(...withInput(i, [{ json: { error: message }, pairedItem: { item: i } }]));
				continue;
			}
			throw new NodeOperationError(ctx.getNode(), message, { itemIndex: i });
		}
	}
	return [returnData];
}
