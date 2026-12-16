/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { createApp, nextTick, ref, shallowRef } from 'vue';
import type { Theme } from '@@/js/theme.js';
import { common } from '@/boot/common.js';

const mocks = vi.hoisted(() => ({
	prefer: {},
	store: {},
	instance: {},
	updateTheme: vi.fn(),
}));

vi.mock('@/preferences.js', () => ({ prefer: mocks.prefer }));
vi.mock('@/store.js', () => ({ store: mocks.store }));
vi.mock('@/instance.js', () => ({ instance: mocks.instance, fetchInstance: async () => {} }));
vi.mock('@/theme.js', () => ({ themeManager: { updateTheme: mocks.updateTheme } }));
vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/accounts.js', () => ({}));
vi.mock('@/custom-emojis.js', () => ({ fetchCustomEmojis: vi.fn() }));
vi.mock('@/widgets/index.js', () => ({ default: vi.fn() }));
vi.mock('@/directives/index.js', () => ({ default: vi.fn() }));
vi.mock('@/components/index.js', () => ({ default: vi.fn() }));
vi.mock('@/ui/deck/deck-store.js', () => ({ deckStore: { ready: Promise.resolve() } }));
vi.mock('@/plugin.js', () => ({ launchPlugins: vi.fn() }));
vi.mock('@/router.js', () => ({}));
vi.mock('@/telemetry.js', () => ({ initTelemetry: vi.fn() }));
vi.mock('@/utility/device-kind.js', () => ({ updateDeviceKind: vi.fn() }));
vi.mock('@/utility/get-account-from-id.js', () => ({}));
vi.mock('@/utility/misskey-api.js', () => ({}));
vi.mock('@/utility/tracking-user-properties.js', () => ({}));
vi.mock('@/utility/unison-reload.js', () => ({ reloadChannel: { addEventListener: vi.fn() } }));

afterEach(() => {
	vi.clearAllMocks();
	window.document.getElementById('misskey_app')?.remove();
});

test.each([
	{ key: 'lightTheme', darkMode: false },
	{ key: 'darkTheme', darkMode: true },
] as const)('起動時に同期済みの $key が空でも、サーバー既定テーマを書き戻さない', async ({ key, darkMode }) => {
	const serverTheme: Theme = { id: 'theme-1', name: 'サーバーテーマ', author: 'test', props: {} };
	const customTheme: Theme = { ...serverTheme, id: 'theme-2', name: '同期テーマ' };
	const theme = shallowRef<Theme | null>(null);
	const state = {
		get [key]() { return theme.value; },
	};
	const commit = vi.fn();
	Object.assign(mocks.prefer, {
		s: state,
		r: {
			darkTheme: ref(null),
			lightTheme: ref(null),
			[key]: theme,
			overridedDeviceKind: ref(null),
			useBlurEffect: ref(false),
			useBlurEffectForModal: ref(false),
		},
		isSyncEnabled: (preference: string) => preference === key,
		commit,
	});
	Object.assign(mocks.store, {
		ready: Promise.resolve(),
		s: { darkMode },
		r: { darkMode: ref(darkMode) },
	});
	Object.assign(mocks.instance, {
		defaultLightTheme: darkMode ? null : JSON.stringify(serverTheme),
		defaultDarkTheme: darkMode ? JSON.stringify(serverTheme) : null,
	});
	const app = createApp({ render: () => null });
	try {
		await common(async () => app);
		expect(commit).not.toHaveBeenCalled();
		expect(mocks.updateTheme).toHaveBeenLastCalledWith(serverTheme);

		theme.value = customTheme;
		await nextTick();
		expect(mocks.updateTheme).toHaveBeenLastCalledWith(customTheme);
		expect(commit).not.toHaveBeenCalled();
	} finally {
		app.unmount();
	}
});
