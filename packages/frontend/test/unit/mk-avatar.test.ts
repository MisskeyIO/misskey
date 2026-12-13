/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { nextTick, ref } from 'vue';
import { preferReactive, preferState } from '../setup.unit.js';
import type { entities } from 'misskey-js';
import MkAvatar from '@/components/global/MkAvatar.vue';

vi.mock('@/components/global/MkA.vue', () => ({ default: { template: '<a><slot/></a>' } }));

const user: entities.UserLite = {
	id: 'user-1',
	username: 'user_1',
	name: null,
	host: null,
	avatarUrl: '/avatar-1.png',
	avatarBlurhash: null,
	avatarDecorations: [],
	emojis: {},
	onlineStatus: 'unknown',
};

function renderAvatar(props: { user: entities.UserLite; forceShowDecoration?: boolean; }) {
	return render(MkAvatar, { props, global: { directives: { 'user-preview': {} } } });
}

describe('MkAvatar', () => {
	beforeEach(() => {
		preferState.enableHighQualityImagePlaceholders = false;
		preferState.showAvatarDecorations = true;
		preferReactive.showAvatarDecorations = ref(true);
	});

	afterEach(() => {
		cleanup();
		delete preferState.enableHighQualityImagePlaceholders;
		delete preferState.showAvatarDecorations;
		delete preferReactive.showAvatarDecorations;
	});

	test('replaces the plain avatar when its source changes and reuses it while the source stays the same', async () => {
		const { container, rerender } = renderAvatar({ user });
		const previous = container.querySelector('img');
		expect(previous?.getAttribute('src')).toBe('/avatar-1.png');

		const updatedUser = { ...user, avatarUrl: '/avatar-2.png' };
		await rerender({ user: updatedUser });
		const current = container.querySelector('img');
		expect(current?.getAttribute('src')).toBe('/avatar-2.png');
		expect(previous?.isConnected).toBe(false);

		await rerender({ user: { ...updatedUser, name: 'Updated name' } });
		expect(container.querySelector('img')).toBe(current);
	});

	test('replaces an existing decoration image when only its source changes', async () => {
		const decoration = { id: 'decoration-1', url: '/decoration-1.png' };
		const { container, rerender } = renderAvatar({ user: { ...user, avatarDecorations: [decoration] } });
		const avatar = container.querySelector('img');
		const previous = container.querySelector('img[src="/decoration-1.png"]');
		expect(previous).not.toBeNull();

		await rerender({ user: { ...user, avatarDecorations: [{ ...decoration, url: '/decoration-2.png' }] } });

		expect(container.querySelector('img')).toBe(avatar);
		expect(container.querySelector('img[src="/decoration-2.png"]')).not.toBeNull();
		expect(previous?.isConnected).toBe(false);
	});

	test('switches both existing images to static URLs and back when data saver changes', async () => {
		const decoration = { id: 'decoration-1', url: '/decoration-1.png' };
		const { container } = renderAvatar({ user: { ...user, avatarDecorations: [decoration] } });
		const sources = () => Array.from(container.querySelectorAll('img'), image => image.getAttribute('src'));
		const original = [user.avatarUrl, decoration.url];
		expect(sources()).toEqual(original);

		const saved = preferReactive.dataSaver.value;
		try {
			preferReactive.dataSaver.value = { avatar: true };
			await nextTick();
			expect(sources()).toEqual([
				expect.stringMatching(/avatar-1\.png\?static=1$/),
				expect.stringMatching(/decoration-1\.png\?static=1$/),
			]);
		} finally {
			preferReactive.dataSaver.value = saved;
		}
		await nextTick();
		expect(sources()).toEqual(original);
	});

	test('clears the placeholder color when switching to an avatar without a blurhash', async () => {
		const { container, rerender } = renderAvatar({ user: { ...user, avatarBlurhash: '000000' } });
		const root = container.querySelector('span');
		expect(root?.style.color).toBeTruthy();
		await rerender({ user });
		expect(root?.style.color).toBe('');
	});

	test('removes the decoration when disabled and keeps the forced preview available', async () => {
		const decoration = { id: 'decoration-1', url: '/decoration-1.png' };
		const { container, rerender } = renderAvatar({ user: { ...user, avatarDecorations: [decoration] } });
		expect(container.querySelector('img[src="/decoration-1.png"]')).not.toBeNull();

		preferState.showAvatarDecorations = false;
		preferReactive.showAvatarDecorations.value = false;
		await nextTick();

		expect(container.querySelector('img[src="/decoration-1.png"]')).toBeNull();
		expect(container.querySelector('img[src="/avatar-1.png"]')).not.toBeNull();

		await rerender({ forceShowDecoration: true });
		expect(container.querySelector('img[src="/decoration-1.png"]')).not.toBeNull();

		await rerender({ forceShowDecoration: false });
		expect(container.querySelector('img[src="/decoration-1.png"]')).toBeNull();
	});
});
