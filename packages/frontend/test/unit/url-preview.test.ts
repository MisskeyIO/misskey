/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, test, assert, afterEach } from 'vitest';
import { render, cleanup, waitFor, type RenderResult } from '@testing-library/vue';
import type { SummalyResult } from '@misskey-dev/summaly';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import MkUrlPreview from '@/components/MkUrlPreview.vue';
import MkYouTubePlayer from '@/components/MkYouTubePlayer.vue';

describe('MkUrlPreview', () => {
	const renderPreviewBy = async (summary: Partial<SummalyResult> & { url: string }): Promise<RenderResult> => {
		if (!summary.player) {
			summary.player = {
				url: null,
				width: null,
				height: null,
				allow: [],
			};
		}

		fetchMock.mockOnceIf((req) => {
			const url = new URL(req.url);
			return url.pathname === '/url';
		}, () => {
			return {
				status: 200,
				body: JSON.stringify(summary),
			};
		});

		const result = render(MkUrlPreview, {
			props: { url: summary.url! },
			global: { directives, components },
		});

		await new Promise<void>(resolve => {
			const observer = new MutationObserver(() => {
				resolve();
				observer.disconnect();
			});
			observer.observe(result.container, { childList: true, subtree: true });
		});

		return result;
	};

	const renderAndOpenPreview = async (summary: Partial<SummalyResult> & { url: string }): Promise<HTMLIFrameElement | null> => {
		const mkUrlPreview = await renderPreviewBy(summary);
		const buttons = mkUrlPreview.getAllByRole('button');
		buttons[0].click();
		// Wait for the click event to be fired
		await Promise.resolve();

		return mkUrlPreview.container.querySelector('iframe');
	};

	afterEach(() => {
		fetchMock.resetMocks();
		cleanup();
	});

	test('Should render the description', async () => {
		const mkUrlPreview = await renderPreviewBy({
			url: 'https://example.local',
			description: 'Mocked description',
		});
		mkUrlPreview.getByText('Mocked description');
	});

	test('Having a player should render a button', async () => {
		const mkUrlPreview = await renderPreviewBy({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: null,
				height: null,
				allow: [],
			},
		});
		const buttons = mkUrlPreview.getAllByRole('button');
		assert.strictEqual(buttons.length, 2, 'two buttons');
	});

	test('Having a player should setup the iframe', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: null,
				height: null,
				allow: [],
			},
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.src, 'https://example.local/player?autoplay=1&auto_play=1');
		assert.isNull(iframe?.getAttribute('referrerpolicy'));
		assert.strictEqual(
			iframe?.getAttribute('sandbox'),
			'allow-popups allow-popups-to-escape-sandbox allow-scripts allow-storage-access-by-user-activation allow-same-origin',
		);
	});

	test.each([
		'https://www.youtube.com/embed/dQw4w9WgXcQ',
		'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
	])('Sets the referrer policy for the final YouTube player URL: %s', async (url) => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local/video',
			player: { url, width: null, height: null, allow: [] },
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.src, `${url}?autoplay=1&auto_play=1`);
		assert.strictEqual(iframe?.getAttribute('referrerpolicy'), 'strict-origin-when-cross-origin');
	});

	test.each([
		'https://example.local/embed/dQw4w9WgXcQ',
		'https://www.youtube.com.example.local/embed/dQw4w9WgXcQ',
		'https://www.youtube.com@example.local/embed/dQw4w9WgXcQ',
		'https://user@www.youtube.com/embed/dQw4w9WgXcQ',
		'https://www.youtube.com:8443/embed/dQw4w9WgXcQ',
		'http://www.youtube.com/embed/dQw4w9WgXcQ',
		'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
	])('Does not set the referrer policy for non-YouTube embed URLs: %s', async (url) => {
		const iframe = await renderAndOpenPreview({
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			player: { url, width: null, height: null, allow: [] },
		});
		assert.exists(iframe, 'iframe should exist');
		assert.isNull(iframe?.getAttribute('referrerpolicy'));
	});

	test('Having a player with `allow` field should set permissions', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: null,
				height: null,
				allow: ['fullscreen', 'web-share'],
			},
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.getAttribute('allow'), 'fullscreen;web-share');
	});

	test('A Summaly proxy response without allow falls back to the default', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: null,
				height: null,
				allow: undefined as any,
			},
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.getAttribute('allow'), 'autoplay;encrypted-media;fullscreen');
	});

	test('Filtering the allow list from the Summaly proxy', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: null,
				height: null,
				allow: ['autoplay', 'camera', 'fullscreen'],
			},
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.getAttribute('allow'), 'autoplay;fullscreen');
	});

	test.each([
		[undefined, 'autoplay;encrypted-media;fullscreen'],
		[['autoplay', 'camera', 'fullscreen'], 'autoplay;fullscreen'],
	])('別ウィンドウでも外部Summalyの権限を補完・制限する: %j', async (allow, expected) => {
		const player = render(MkYouTubePlayer, {
			props: {
				urlOrSummalyResult: {
					url: 'https://example.local',
					player: { url: 'https://example.local/player', width: null, height: null, allow },
				} as SummalyResult,
			},
			global: { directives, components, stubs: { MkWindow: { template: '<div><slot/></div>' } } },
		});

		await waitFor(() => {
			assert.strictEqual(player.container.querySelector('iframe')?.getAttribute('allow'), expected);
		});
	});

	test('Sets the referrer policy for the separate-window YouTube player', async () => {
		const url = 'https://www.youtube.com/embed/dQw4w9WgXcQ';
		const player = render(MkYouTubePlayer, {
			props: {
				urlOrSummalyResult: {
					url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
					title: null,
					icon: null,
					description: null,
					thumbnail: null,
					thumbnailStyle: null,
					sitename: null,
					player: { url, width: null, height: null, allow: [] },
					activityPub: null,
					fediverseCreator: null,
				},
			},
			global: { directives, components, stubs: { MkWindow: { template: '<div><slot/></div>' } } },
		});

		const iframe = await waitFor(() => {
			const iframe = player.container.querySelector('iframe');
			assert.exists(iframe, 'iframe should exist');
			return iframe;
		});
		assert.strictEqual(iframe.src, `${url}?autoplay=1&auto_play=1`);
		assert.strictEqual(iframe.getAttribute('referrerpolicy'), 'strict-origin-when-cross-origin');
	});

	test('Having a player width should keep the fixed aspect ratio', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: 400,
				height: 200,
				allow: [],
			},
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.parentElement?.style.paddingTop, '50%');
	});

	test('Having a player width should keep the fixed height', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://example.local',
			player: {
				url: 'https://example.local/player',
				width: null,
				height: 200,
				allow: [],
			},
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.parentElement?.style.paddingTop, '200px');
	});

	test('Loading a tweet in iframe', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://twitter.com/i/web/status/1685072521782325249',
		});
		assert.exists(iframe, 'iframe should exist');
		assert.strictEqual(iframe?.getAttribute('allow'), 'fullscreen;web-share');
		assert.strictEqual(iframe?.getAttribute('sandbox'), 'allow-popups allow-popups-to-escape-sandbox allow-scripts allow-same-origin');
	});

	test('Loading a post in iframe', async () => {
		const iframe = await renderAndOpenPreview({
			url: 'https://x.com/i/web/status/1685072521782325249',
		});
		assert.exists(iframe, 'iframe should exist');
		assert.isNull(iframe?.getAttribute('referrerpolicy'));
		assert.strictEqual(iframe?.getAttribute('allow'), 'fullscreen;web-share');
		assert.strictEqual(iframe?.getAttribute('sandbox'), 'allow-popups allow-popups-to-escape-sandbox allow-scripts allow-same-origin');
	});
});
