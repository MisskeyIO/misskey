/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h } from 'vue';
import XNavbar from '@/ui/_common_/navbar.vue';

const { openIoFeedbackModal, openInstanceMenu, showRecap } = vi.hoisted(() => ({
	openIoFeedbackModal: vi.fn(),
	openInstanceMenu: vi.fn(),
	showRecap: vi.fn(),
}));

vi.mock('@/utility/io-feedback.js', () => ({ openIoFeedbackModal }));
vi.mock('@/ui/_common_/common.js', () => ({ openInstanceMenu }));
vi.mock('@/composables/use-recap-banner.js', () => ({ useRecapBanner: showRecap }));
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
vi.mock('@/i18n.js', () => ({ i18n: { ts: {
	instance: 'Instance', widgets: 'Widgets', timeline: 'Timeline', controlPanel: 'Control panel', more: 'More', feedback: 'Feedback', settings: 'Settings', note: 'Note', account: 'Account',
	_recap2026: { title: 'My year', openBanner: 'RECAP 2026', banner: 'View recap', shortBanner: 'Recap' },
} } }));
vi.mock('@/instance.js', () => ({ instance: { name: 'Test', iconUrl: null } }));
vi.mock('@/router.js', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/accounts.js', () => ({ getAccountMenu: vi.fn() }));
vi.mock('@/i.js', () => ({ $i: null }));

afterEach(() => {
	cleanup();
	openIoFeedbackModal.mockReset();
	openInstanceMenu.mockReset();
	showRecap.mockReset();
});

const MkA = defineComponent({
	props: { to: { type: String, required: true } },
	setup: (props, { slots }) => () => h('a', { href: props.to }, slots.default?.()),
});

function renderNavbar(asDrawer = true) {
	return render(XNavbar, {
		props: { asDrawer },
		global: {
			components: { MkA, MkAvatar: { render: () => null }, MkAcct: { render: () => null } },
			directives: { tooltip: {} },
		},
	});
}

describe('navbar settings and feedback items', () => {
	test('keeps the server menu and recap as separate targets before the timeline in the drawer', async () => {
		showRecap.mockReturnValue(true);
		const { getByRole, emitted } = renderNavbar();
		const logo = getByRole('button', { name: 'Test' });
		const recap = getByRole('link', { name: 'RECAP 2026' });
		expect(logo.nextElementSibling).toBe(recap);
		expect(recap.getAttribute('href')).toBe('/recap/2026');
		expect(recap.textContent).toBe('View recap');
		expect(recap.compareDocumentPosition(getByRole('link', { name: 'Timeline' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		await fireEvent.click(logo);
		expect(openInstanceMenu).toHaveBeenCalledOnce();
		expect(emitted('navigate')).toBeUndefined();
		recap.addEventListener('click', event => event.preventDefault());
		await fireEvent.click(recap);
		expect(emitted('navigate')).toHaveLength(1);
		expect(openInstanceMenu).toHaveBeenCalledOnce();
	});

	test('leaves the normal navigation unchanged outside the campaign', () => {
		showRecap.mockReturnValue(false);
		const { queryByRole } = renderNavbar();
		expect(queryByRole('link', { name: 'RECAP 2026' })).toBeNull();
	});

	test('keeps an accessible link with a short label on a narrow sidebar', () => {
		showRecap.mockReturnValue(true);
		const { getByRole } = renderNavbar(false);
		const link = getByRole('link', { name: 'RECAP 2026' });
		expect(link.textContent).toBe('Recap');
		expect(link.getAttribute('href')).toBe('/recap/2026');
	});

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
