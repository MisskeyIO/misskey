/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h } from 'vue';
import MkNoteDraftsDialog from '@/components/MkNoteDraftsDialog.vue';
import I18n from '@/components/global/I18n.vue';
import Mfm from '@/components/global/MkMfm.js';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';

vi.mock('@/os.js', () => ({}));

vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: vi.fn(async () => 1),
}));

vi.mock('@/components/MkModalWindow.vue', () => ({
	default: { template: '<div><slot name="header"/><slot/></div>' },
}));

afterEach(() => {
	cleanup();
	miLocalStorage.removeItem('drafts');
});

function renderDrafts(scheduled: boolean, draft: { text: string; cw?: string; files?: { id: string }[] }) {
	return render(MkNoteDraftsDialog, {
		props: { scheduled },
		global: {
			components: { I18n, Mfm },
			stubs: {
				MkAcct: true,
				MkAvatar: true,
				MkTime: true,
				MkResult: true,
				MkStickyContainer: { template: '<div><slot name="header"/><slot/></div>' },
				MkPagination: defineComponent({
					setup: (_, { slots }) => () => h('div', slots.default?.({
						items: [{
							id: 'draft-1',
							visibility: 'public',
							createdAt: '2025-01-01T00:00:00Z',
							scheduledAt: scheduled ? '2030-01-01T00:00:00Z' : null,
							isActuallyScheduled: scheduled,
							...draft,
						}],
					})),
				}),
			},
			directives: { tooltip: {}, panel: {}, 'click-anime': {} },
		},
	});
}

test.each([false, true])('renders MFM in the draft card (scheduled: %s)', (scheduled) => {
	const { getByText } = renderDrafts(scheduled, { text: '**Bold draft**\n~~Struck text~~' });

	expect(getByText('Bold draft').tagName).toBe('B');
	expect(getByText('Struck text').tagName).toBe('DEL');
	expect(getByText(scheduled ? i18n.ts._drafts.cancelSchedule : i18n.ts._drafts.restore)).toBeTruthy();
});

test('renders block MFM alongside the attachment count', () => {
	const { getByText } = renderDrafts(true, {
		text: '<center>Centered draft</center>',
		files: [{ id: 'file-1' }],
	});

	expect(getByText('Centered draft').style.textAlign).toBe('center');
	expect(getByText(`(${i18n.tsx.withNFiles({ n: 1 })})`)).toBeTruthy();
});

test('renders the content warning as MFM in the list', () => {
	const { getByText, queryByText } = renderDrafts(true, { cw: '**Content warning**', text: 'Hidden draft body' });

	expect(getByText('Content warning').tagName).toBe('B');
	expect(queryByText('Hidden draft body')).toBeNull();
});

test('renders MFM in the legacy draft card', async () => {
	miLocalStorage.setItem('drafts', JSON.stringify({
		'draft-1': { updatedAt: '2025-01-01T00:00:00Z', data: { text: '**Legacy draft**' } },
	}));
	const { getByRole, getByText } = renderDrafts(false, { text: '' });

	await fireEvent.mouseDown(getByRole('button', { name: i18n.ts._drafts.legacy }));

	expect(getByText('Legacy draft').tagName).toBe('B');
});
