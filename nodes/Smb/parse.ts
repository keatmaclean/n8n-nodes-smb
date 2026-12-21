/**
 * Parsers for smbclient's human-readable output.
 *
 * The format is not a stable API, so everything here is deliberately tolerant
 * (parse from the right, ignore lines we do not understand) and covered by
 * tests.
 */

export interface ParsedEntry {
	name: string;
	/** Segments of the directory that contains this entry (from the share root). */
	parent: string[];
	isDirectory: boolean;
	attributes: string;
	size: number;
	modified: Date | null;
}

const MONTHS: Record<string, number> = {
	jan: 0,
	feb: 1,
	mar: 2,
	apr: 3,
	may: 4,
	jun: 5,
	jul: 6,
	aug: 7,
	sep: 8,
	oct: 9,
	nov: 10,
	dec: 11,
};

// "  <name>   <ATTRS>   <size>  Mon Jan  1 12:00:00 2024"
// Anchoring on the date at the end lets names contain spaces.
const ENTRY_RE =
	/^ {2}(.+?)\s+([A-Za-z]*)\s+(\d+)\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/;

const STATUS_RE = /NT_STATUS_[A-Z0-9_]+/g;

function isHeader(line: string): boolean {
	return line.startsWith('\\');
}

function headerToSegments(line: string): string[] {
	return line
		.replace(/\\\*$/, '')
		.split('\\')
		.filter((s) => s.length > 0);
}

export function parseLs(
	output: string,
	baseDir: string[],
	options: { includeDots?: boolean } = {},
): ParsedEntry[] {
	const entries: ParsedEntry[] = [];
	let current = baseDir;
	for (const line of output.split(/\r?\n/)) {
		if (isHeader(line)) {
			current = headerToSegments(line);
			continue;
		}
		const m = ENTRY_RE.exec(line);
		if (!m) continue;
		const name = m[1];
		if (!options.includeDots && (name === '.' || name === '..')) continue;
		const month = MONTHS[m[4].toLowerCase()];
		const modified =
			month === undefined
				? null
				: new Date(Number(m[9]), month, Number(m[5]), Number(m[6]), Number(m[7]), Number(m[8]));
		entries.push({
			name,
			parent: current,
			isDirectory: m[2].includes('D'),
			attributes: m[2],
			size: Number(m[3]),
			modified,
		});
	}
	return entries;
}

/**
 * NT_STATUS_* codes found in output, ignoring file listing lines so a file
 * that happens to be named like a status code cannot trigger a false error.
 */
export function listStatuses(output: string): string[] {
	const found: string[] = [];
	for (const line of output.split(/\r?\n/)) {
		if (isHeader(line) || ENTRY_RE.test(line)) continue;
		for (const m of line.matchAll(STATUS_RE)) {
			if (!found.includes(m[0])) found.push(m[0]);
		}
	}
	return found;
}

export function hasCommandNotFound(output: string, verb: string): boolean {
	return output.split(/\r?\n/).some((l) => l.trim() === `${verb}: command not found`);
}

/** `allinfo` prints `key: value` lines; repeated keys are joined with "; ". */
export function parseAllInfo(output: string): Record<string, string> {
	const info: Record<string, string> = {};
	for (const line of output.split(/\r?\n/)) {
		if (line.includes('NT_STATUS_')) continue;
		const m = /^([A-Za-z_]+):\s*(.*?)\s*$/.exec(line);
		if (!m) continue;
		info[m[1]] = m[1] in info ? `${info[m[1]]}; ${m[2]}` : m[2];
	}
	return info;
}
