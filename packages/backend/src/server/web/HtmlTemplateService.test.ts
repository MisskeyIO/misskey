/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { promises as fsp } from 'node:fs';
import { expect, test, vi } from 'vitest';
import type { Config } from '@/config.js';
import type { MetaEntityService } from '@/core/entities/MetaEntityService.js';
import type { MiMeta } from '@/models/Meta.js';
import { HtmlTemplateService } from './HtmlTemplateService.js';
import { BasePage } from './views/base.js';

vi.mock('@/core/entities/MetaEntityService.js', () => ({
	MetaEntityService: class {},
}));

function createService() {
	return new HtmlTemplateService({
		rootDir: '/project',
		url: 'https://example.test',
		version: 'test',
		frontendManifestExists: true,
	} as Config, {} as MiMeta, {
		packDetailed: vi.fn().mockResolvedValue({}),
	} as unknown as MetaEntityService);
}

const entryJs = 'scripts/current.js';
const manifest = JSON.stringify({
	'src/_boot_.ts': { isEntry: true, file: entryJs },
});

test('concurrent first renders wait for the built frontend entry', async () => {
	const pendingManifest = Promise.withResolvers<string>();
	const readFile = vi.spyOn(fsp, 'readFile').mockImplementation(async file => {
		if (String(file).endsWith('/manifest.json')) return pendingManifest.promise;
		return '';
	});
	const service = createService();

	const first = service.getCommonData();
	const second = service.getCommonData();
	pendingManifest.resolve(manifest);

	for (const data of await Promise.all([first, second])) {
		const html = await BasePage(data);
		expect(html).toContain(`const CLIENT_ENTRY = "${entryJs}"`);
		expect(html).not.toContain('/vite/@vite/client');
	}
	expect(readFile.mock.calls.filter(([file]) => String(file).endsWith('/manifest.json'))).toHaveLength(1);
});

test('frontend preparation can recover after a failed manifest parse', async () => {
	const readFile = vi.spyOn(fsp, 'readFile').mockImplementation(async file => {
		return String(file).endsWith('/manifest.json') ? '{' : '';
	});
	const service = createService();
	await expect(service.getCommonData()).rejects.toThrow(SyntaxError);

	readFile.mockImplementation(async file => {
		return String(file).endsWith('/manifest.json') ? manifest : '';
	});
	await expect(service.getCommonData()).resolves.toMatchObject({
		frontendViteFiles: { entryJs },
	});
});
