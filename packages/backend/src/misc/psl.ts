import { createRequire } from 'node:module';
import type * as Psl from 'psl';

const requirePsl = createRequire(import.meta.url);
let psl: typeof Psl | undefined;

export function getPsl(): typeof Psl {
	// Resolve the installed CommonJS entry at runtime so callers can stay synchronous.
	return psl ??= requirePsl('psl');
}

type PslParseResult = ReturnType<typeof Psl.parse>;
type PslErrorResult = Extract<PslParseResult, { error: unknown }>;

export const isPslError = (result: PslParseResult): result is PslErrorResult => 'error' in result;
