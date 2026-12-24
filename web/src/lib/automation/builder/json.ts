const space = /[ \t\n\r]*/y;
const scalar = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** Where the text stops being JSON. Browsers word this differently, and some give no position at all. */
export function jsonErrorAt(text: string): number | undefined {
	let at = 0;
	/** Moves past whatever matches here. */
	function read(pattern: RegExp) {
		pattern.lastIndex = at;
		const found = pattern.test(text);
		if (found) at = pattern.lastIndex;
		return found;
	}
	function next() {
		read(space);
		return text[at];
	}
	const take = (char: string) => next() === char && !!++at;
	function list(end: string, item: () => boolean) {
		at++;
		if (take(end)) return true;
		do {
			if (!item()) return false;
		} while (take(','));
		return take(end);
	}
	function value(): boolean {
		const char = next();
		return char === '{' ? list('}', () => next() === '"' && read(scalar) && take(':') && value())
			: char === '[' ? list(']', value) : read(scalar);
	}
	return value() && next() === undefined ? undefined : at;
}

export function jsonProblem(text: string): string {
	try {
		const at = jsonErrorAt(text);
		if (at !== undefined) {
			const lines = text.slice(0, at).split('\n');
			return `This is not valid JSON. Check line ${lines.length}, column ${lines.at(-1)!.length + 1}.`;
		}
	} catch { /* Nested too deeply to follow. */ }
	return 'This is not valid JSON.';
}
