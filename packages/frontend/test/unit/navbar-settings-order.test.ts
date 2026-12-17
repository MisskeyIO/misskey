/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h } from 'vue';
import XNavbar from '@/ui/_common_/navbar.vue';

const { openIoFeedbackModal } = vi.hoisted(() => ({ openIoFeedbackModal: vi.fn() }));

vi.mock('@/utility/io-feedback.js', () => ({ openIoFeedbackModal }));
vi.mock('@/ui/_common_/common.js', () => ({ openInstanceMenu: vi.fn() }));
vi.mock('@/os.js', () => ({ post: vi.fn(), popupMenu: vi.fn(), popupAsyncWithDialog: vi.fn() }));
vi.mock('@/navbar.js', () => ({ navbarItemDef: {} }));
vi.mock('@/store.js', async () => {
	const { ref } = await import('vue');
	return { store: { r: { menuDisplay: ref('sideFull') }, set: vi.fn() } };
});
vi.mock('@/preferences.js', async () => {
	const { ref } = await import('vue');
	return { prefer: { r: { menu: ref([]), showNavbarSubButtons: ref(false) }, s: { animation: false } } };
});
vi.mock('@/i18n.js', () => ({ i18n: { ts: { instance: 'Instance', widgets: 'Widgets', timeline: 'Timeline', controlPanel: 'Control panel', more: 'More', feedback: 'Feedback', settings: 'Settings', note: 'Note', account: 'Account' } } }));
vi.mock('@/instance.js', () => ({ instance: { name: 'Test', iconUrl: null } }));
vi.mock('@/router.js', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/accounts.js', () => ({ getAccountMenu: vi.fn() }));
vi.mock('@/i.js', () => ({ $i: null }));

afterEach(() => {
	cleanup();
	openIoFeedbackModal.mockReset();
});

const MkA = defineComponent({
	props: { to: { type: String, required: true } },
	setup: (props, { slots }) => () => h('a', { href: props.to }, slots.default?.()),
});

function renderNavbar() {
	return render(XNavbar, {
		props: { asDrawer: true },
		global: {
			components: { MkA, MkAvatar: { render: () => null }, MkAcct: { render: () => null } },
			directives: { tooltip: {} },
		},
	});
}

describe('navbar settings and feedback items', () => {
	test('settings link comes before the feedback button so it is not pushed behind the post button', () => {
		const { getByRole } = renderNavbar();

		const settings = getByRole('link', { name: 'Settings' });
		const feedback = getByRole('button', { name: 'Feedback' });

		expect(settings.getAttribute('href')).toBe('/settings');
		expect(settings.compareDocumentPosition(feedback) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test('feedback button still opens the feedback modal', async () => {
		const { getByRole } = renderNavbar();

		await fireEvent.click(getByRole('button', { name: 'Feedback' }));

		expect(openIoFeedbackModal).toHaveBeenCalledOnce();
	});
});
