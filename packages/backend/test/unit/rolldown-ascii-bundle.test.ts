/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { rolldown } from 'rolldown';
import { expect, test } from 'vitest';
import { asciiChunksPlugin } from '../../rolldown.config.js';

test('preserves Unicode behavior while emitting ASCII JavaScript', async () => {
	const source = [
		'/*! 日本語 🚀 */',
		'const 𐐀 = "日本語🚀";',
		'const text = `前:${𐐀}:後`;',
		'const tag = (parts, value) => [parts[0], parts.raw[0], value, Object.isFrozen(parts.raw)];',
		'const raw = tag`雨🚀\\n${text}`;',
		'const unicode = /[🚀-🚲]\\p{Script=Han}+/u;',
		'const legacy = /🚀+/;',
		'const sets = /[\\p{Script=Han}&&[^日]]/v;',
		'globalThis.result = [𐐀, text, raw, unicode.source, unicode.flags, unicode.exec("🚁日本")?.[0], legacy.exec("🚀")?.[0], sets.test("本"), sets.test("日")];',
	].join('\n');
	const bundle = await rolldown({
		input: 'fixture.js',
		plugins: [
			{
				name: 'fixture',
				resolveId: id => id === 'fixture.js' ? id : null,
				load: id => id === 'fixture.js' ? source : null,
			},
			asciiChunksPlugin(),
		],
	});

	try {
		const { output: [chunk] } = await bundle.generate({ minify: true, sourcemap: true });
		const original: { result?: unknown } = {};
		const escaped: { result?: unknown } = {};
		runInNewContext(source, original);
		runInNewContext(chunk.code, escaped);
		expect(original.result).toBeDefined();
		expect(escaped.result).toEqual(original.result);
		expect(chunk.code).not.toMatch(/\P{ASCII}/u);
		expect(chunk.code).toContain('/*!');
		expect(chunk.map?.sourcesContent).toContain(source);
	} finally {
		await bundle.close();
	}
});

test.each([true, false])('preserves runtime names with minify=%s', async minify => {
	const source = [
		'let NotificationService = class NotificationService { static label = "通知"; };',
		'function decorate(value: Function) { globalThis.decoratedName = value.name; }',
		'@decorate class DecoratedService { static label = "役割"; }',
		'globalThis.names = [NotificationService.name, DecoratedService.name];',
	].join('\n');
	const bundle = await rolldown({
		input: 'names.ts',
		tsconfig: resolve(import.meta.dirname, '../../tsconfig.json'),
		plugins: [
			{
				name: 'names',
				resolveId: id => id === 'names.ts' ? id : null,
				load: id => id === 'names.ts' ? source : null,
			},
			asciiChunksPlugin(),
		],
	});

	try {
		const { output: [chunk] } = await bundle.generate({ minify, keepNames: true, sourcemap: true });
		const runtime: { names?: string[]; decoratedName?: string } = {};
		runInNewContext(chunk.code, runtime);
		expect(runtime.names).toEqual(['NotificationService', 'DecoratedService']);
		expect(runtime.decoratedName).toBe('DecoratedService');
		expect(chunk.code).not.toMatch(/\P{ASCII}/u);
	} finally {
		await bundle.close();
	}
});

for (const directory of ['built', 'built-test']) {
	const builtDir = resolve(import.meta.dirname, '../..', directory);
	test.skipIf(!existsSync(join(builtDir, 'entry.js')))(`${directory} emits only ASCII JS and excludes Express adapter sources`, async () => {
		const files = await readdir(builtDir, { recursive: true });
		const chunks = files.filter(name => name.endsWith('.js'));
		expect(chunks).toContain('entry.js');

		const bundledSources = [];
		for (const file of chunks) {
			const path = join(builtDir, file);
			const code = await readFile(path, 'utf8');
			expect(code, file).not.toMatch(/\P{ASCII}/u);
			if (!files.includes(`${file}.map`)) continue;
			const map = JSON.parse(await readFile(`${path}.map`, 'utf8')) as { sources: string[] };
			bundledSources.push(...map.sources);
		}

		expect(bundledSources.some(source => source.endsWith('/@nestjs/core/nest-factory.js'))).toBe(true);
		expect(bundledSources.filter(source => /[\\/]node_modules[\\/](?:@nestjs[\\/]platform-express|express|multer)[\\/]/.test(source))).toEqual([]);
	});
}
