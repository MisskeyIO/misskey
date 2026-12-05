/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { beforeAll, describe, expect, test, vi } from 'vitest';

let swScript: string;

beforeAll(async () => {
	const { outputFiles } = await build({
		absWorkingDir: resolve(process.cwd(), '../sw'),
		entryPoints: ['src/sw.ts'],
		bundle: true,
		write: false,
		external: ['idb-keyval'],
		define: { _DEV_: 'false', _VERSION_: '"test"' },
	});
	swScript = outputFiles[0].text;
});

async function receivePush(
	windows: { focused: boolean; visibilityState: DocumentVisibilityState }[],
	data: { type: string; body: unknown },
) {
	const worker = new EventTarget();
	const showNotification = vi.fn<(title: string, options: NotificationOptions & { renotify?: boolean }) => Promise<void>>();
	const matchAll = vi.fn().mockResolvedValue(windows);
	runInNewContext(swScript, {
		addEventListener: worker.addEventListener.bind(worker),
		caches: {
			match: async () => Response.json({
				_notification: { youGotMention: 'Mention from {name}', _actions: { reply: 'Reply' } },
			}),
		},
		clients: { matchAll },
		crypto: globalThis.crypto,
		fetch: globalThis.fetch,
		origin: 'https://example.test',
		registration: { showNotification },
		require: () => ({ get: async () => undefined, set: async () => undefined }),
		WebSocket,
	});

	const waitUntil = vi.fn<(promise: Promise<void>) => void>();
	worker.dispatchEvent(Object.assign(new Event('push'), {
		data: { json: () => ({ ...data, userId: 'user-1', dateTime: Date.now() }) },
		waitUntil,
	}));
	await waitUntil.mock.calls[0]?.[0];
	expect(matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
	expect(showNotification).toHaveBeenCalledTimes(1);
	return showNotification.mock.lastCall!;
}

const visibleAndFocused = { focused: true, visibilityState: 'visible' } as const;
const visibleWithoutFocus = { focused: false, visibilityState: 'visible' } as const;
const hidden = { focused: false, visibilityState: 'hidden' } as const;
const chatMessage = {
	type: 'newChatMessage',
	body: {
		text: 'Hello',
		fromUser: { username: 'user-2' },
		fromUserId: 'user-2',
	},
};

describe('Web Push notification sound', () => {
	test('still shows a regular notification and its actions when a window is in the foreground', async () => {
		const [title, options] = await receivePush([hidden, visibleAndFocused], {
			type: 'notification',
			body: {
				type: 'mention',
				user: { username: 'user-2' },
				note: { text: 'Hello' },
			},
		});

		expect(title).toBe('Mention from user-2');
		expect(options).toMatchObject({
			body: 'Hello',
			silent: true,
			actions: [expect.objectContaining({ action: 'reply' })],
		});
	});

	test('silences chat notification replacements in the foreground', async () => {
		const [title, options] = await receivePush([visibleAndFocused], chatMessage);

		expect(title).toBe('user-2: Hello');
		expect(options).toMatchObject({ tag: 'chat:user:user-2', silent: true, renotify: false });
	});

	test.each([
		{ windows: [], description: 'no open window' },
		{ windows: [hidden], description: 'a hidden window' },
		{ windows: [visibleWithoutFocus], description: 'a visible window without focus' },
	])('preserves the normal chat alert with $description', async ({ windows }) => {
		const [, options] = await receivePush(windows, chatMessage);

		expect(options).not.toHaveProperty('silent');
		expect(options).toMatchObject({ tag: 'chat:user:user-2', renotify: true });
	});
});
