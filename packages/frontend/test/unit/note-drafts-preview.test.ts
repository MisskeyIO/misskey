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
import * as os from '@/os.js';

vi.mock('@/os.js', () => ({
	alert: vi.fn(),
	apiWithDialog: vi.fn(),
	confirm: vi.fn(),
}));

vi.mock('@/i.js', async (importOriginal) => ({
	...await importOriginal<typeof import('@/i.js')>(),
	$i: { id: 'user-1', username: 'user-1', host: null, policies: { noteDraftLimit: 10 } },
}));

vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: vi.fn(async () => 1),
}));

vi.mock('@/components/MkModalWindow.vue', () => ({
	default: {
		emits: ['click', 'close', 'closed', 'esc'],
		template: '<div><slot name="header"/><slot/></div>',
	},
}));

afterEach(() => {
	cleanup();
	vi.mocked(os.alert).mockReset();
	vi.mocked(os.apiWithDialog).mockReset();
	vi.mocked(os.confirm).mockReset();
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

const legacyDrafts = {
	'draft-2': { updatedAt: '2025-01-01T00:00:00Z', data: { text: 'Another legacy draft' } },
	'draft-1': {
		updatedAt: '2025-01-01T00:00:00Z',
		reply: { id: 'note-1' },
		data: { text: 'Reply draft' },
	},
};

async function renderLegacyDrafts(drafts: Partial<typeof legacyDrafts> = legacyDrafts) {
	miLocalStorage.setItem('drafts', JSON.stringify(drafts));
	const view = renderDrafts(false, { text: 'Server draft' });
	await fireEvent.mouseDown(view.getByRole('button', { name: i18n.ts._drafts.legacy }));
	return view;
}

test('keeps the legacy draft when deletion is canceled', async () => {
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: true });
	const { getAllByRole, getByText } = await renderLegacyDrafts();

	await fireEvent.click(getAllByRole('button', { name: i18n.ts._drafts.delete })[1]);

	expect(os.confirm).toHaveBeenCalledWith({ type: 'warning', text: i18n.ts._drafts.deleteAreYouSure });
	expect(miLocalStorage.getItem('drafts')).toBe(JSON.stringify(legacyDrafts));
	expect(getByText('Reply draft')).toBeTruthy();
	expect(os.apiWithDialog).not.toHaveBeenCalled();
});

test('deletes the selected legacy draft after migration fails and preserves the other draft', async () => {
	vi.mocked(os.confirm).mockResolvedValue({ canceled: false });
	vi.mocked(os.apiWithDialog).mockRejectedValueOnce({ code: 'NO_SUCH_REPLY_TARGET', message: 'No such reply target.' });
	const { getAllByRole, getByText, queryByText } = await renderLegacyDrafts();
	await fireEvent.click(getAllByRole('button', { name: i18n.ts._drafts.migrate })[1]);
	expect(os.apiWithDialog).toHaveBeenCalledWith('notes/drafts/create', expect.objectContaining({ replyId: 'note-1' }));
	expect(miLocalStorage.getItem('drafts')).toBe(JSON.stringify(legacyDrafts));
	expect(getByText('Reply draft')).toBeTruthy();

	await fireEvent.click(getAllByRole('button', { name: i18n.ts._drafts.delete })[1]);

	expect(miLocalStorage.getItem('drafts')).toBe(JSON.stringify({ 'draft-2': legacyDrafts['draft-2'] }));
	expect(queryByText('Reply draft')).toBeNull();
	expect(getByText('Another legacy draft')).toBeTruthy();
	expect(os.apiWithDialog).toHaveBeenCalledTimes(1);
});

test('returns to the server draft list when the last legacy draft is deleted', async () => {
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: false });
	const { getByRole, getByText, queryByRole } = await renderLegacyDrafts({ 'draft-1': legacyDrafts['draft-1'] });

	await fireEvent.click(getByRole('button', { name: i18n.ts._drafts.delete }));

	expect(miLocalStorage.getItem('drafts')).toBe('{}');
	expect(queryByRole('button', { name: i18n.ts._drafts.legacy })).toBeNull();
	expect(getByText('Server draft')).toBeTruthy();
	expect(os.apiWithDialog).not.toHaveBeenCalled();
});

test('preserves a legacy draft updated while its deletion confirmation is open', async () => {
	const updated = {
		...legacyDrafts,
		'draft-1': { ...legacyDrafts['draft-1'], data: { text: 'Updated reply draft' } },
	};
	vi.mocked(os.confirm).mockImplementationOnce(async () => {
		miLocalStorage.setItem('drafts', JSON.stringify(updated));
		return { canceled: false };
	});
	const { getAllByRole, getByText } = await renderLegacyDrafts();

	await fireEvent.click(getAllByRole('button', { name: i18n.ts._drafts.delete })[1]);

	expect(miLocalStorage.getItem('drafts')).toBe(JSON.stringify(updated));
	expect(getByText('Updated reply draft')).toBeTruthy();
});
