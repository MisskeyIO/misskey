/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import type * as Misskey from 'misskey-js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import MkMediaImage from '@/components/MkMediaImage.vue';

function dummyFile(overrides: Partial<Misskey.entities.DriveFile>): Misskey.entities.DriveFile {
	return {
		id: 'file-1',
		createdAt: '2000-01-01T00:00:00.000Z',
		isSensitive: false,
		name: 'sample.bin',
		thumbnailUrl: null,
		url: 'https://example.test/sample.bin',
		type: 'application/octet-stream',
		size: 1,
		md5: '00000000000000000000000000000000',
		blurhash: null,
		comment: null,
		properties: {},
		folderId: null,
		folder: null,
		userId: null,
		user: null,
		...overrides,
	};
}

function renderImage(overrides: Partial<Misskey.entities.DriveFile>) {
	return render(MkMediaImage, {
		props: { image: dummyFile(overrides) },
		global: { directives, components },
	});
}

describe('MkMediaImage animated format badge', () => {
	afterEach(() => {
		cleanup();
	});

	test.each(['image/apng', 'image/vnd.mozilla.apng'])('%s shows APNG, not GIF', (type) => {
		const r = renderImage({ type, name: 'sample.apng' });
		expect(r.queryByText('APNG')).not.toBeNull();
		expect(r.queryByText('GIF')).toBeNull();
	});

	test('image/gif shows GIF, not APNG', () => {
		const r = renderImage({ type: 'image/gif', name: 'sample.gif' });
		expect(r.queryByText('GIF')).not.toBeNull();
		expect(r.queryByText('APNG')).toBeNull();
	});

	test.each(['image/png', 'image/jpeg'])('%s shows no animated badge', (type) => {
		const r = renderImage({ type });
		expect(r.queryByText('GIF')).toBeNull();
		expect(r.queryByText('APNG')).toBeNull();
	});

	test('APNG badge coexists with ALT', () => {
		const r = renderImage({ type: 'image/apng', comment: 'dummy alt text' });
		expect(r.queryByText('APNG')).not.toBeNull();
		expect(r.queryByText('ALT')).not.toBeNull();
	});
});
