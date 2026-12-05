/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { h, Suspense } from 'vue';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import MkError from '@/components/global/MkError.vue';
import MkLoading from '@/components/global/MkLoading.vue';
import MkResult from '@/components/global/MkResult.vue';
import MkSystemIcon from '@/components/global/MkSystemIcon.vue';
import { i18n } from '@/i18n.js';
import UserProfile from '@/pages/user/index.vue';

vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: vi.fn().mockResolvedValue({ id: 'user-1', username: 'user-1', host: null }),
}));

vi.mock('@/page.js', () => ({ definePage: vi.fn() }));

vi.mock('@/components/global/MkA.vue', () => ({
	default: { template: '<a><slot/></a>' },
}));

vi.mock('@/pages/user/home.vue', () => ({
	__esModule: true,
	default: { render: () => h('div', 'Profile overview') },
}));

vi.mock('@/pages/user/files.vue', () => {
	throw new TypeError('Importing a module script failed');
});

vi.mock('@/pages/user/raw.vue', () => {
	throw new TypeError('Importing a module script failed');
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

test.each([i18n.ts.files, 'Raw'])('shows a reload action when the %s tab cannot load and allows switching back', async (tabTitle) => {
	const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
	const errorHandler = vi.fn();
	const view = render({
		render: () => h(Suspense, null, {
			default: () => h(UserProfile, { acct: 'user-1' }),
		}),
	}, {
		global: {
			components: {
				MkError,
				MkLoading,
				MkResult,
				MkSystemIcon,
				PageWithHeader: {
					props: ['tabs'],
					emits: ['update:tab'],
					template: `
						<div>
							<nav>
								<button v-for="tab in tabs" :key="tab.key" @click="$emit('update:tab', tab.key)">{{ tab.title }}</button>
							</nav>
							<slot/>
						</div>
					`,
				},
			},
			config: { errorHandler },
		},
	});

	await view.findByText('Profile overview');
	await fireEvent.click(view.getByRole('button', { name: tabTitle }));

	await waitFor(() => expect(errorHandler).toHaveBeenCalledOnce());
	await view.findByText(i18n.ts.pageLoadError);
	await fireEvent.click(view.getByRole('button', { name: i18n.ts.reload }));
	expect(reload).toHaveBeenCalledOnce();

	await fireEvent.click(view.getByRole('button', { name: i18n.ts.overview }));
	await view.findByText('Profile overview');
	expect(view.queryByText(i18n.ts.pageLoadError)).toBeNull();
});
