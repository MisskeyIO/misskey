/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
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
	$i: { id: 'user-1', username: 'user-1', host: null, isCat: true, policies: { noteDraftLimit: 10 } },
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

const paginatorReload = vi.fn();

vi.mock('@/utility/paginator.js', () => ({
	Paginator: class {
		reload = paginatorReload;
	},
}));

afterEach(() => {
	cleanup();
	vi.mocked(os.alert).mockReset();
	vi.mocked(os.apiWithDialog).mockReset();
	vi.mocked(os.confirm).mockReset();
	paginatorReload.mockReset();
	miLocalStorage.removeItem('drafts');
});

type DraftOverrides = {
	text?: string | null;
	cw?: string | null;
	hashtag?: string | null;
	user?: { id: string; username: string; host: null; isCat?: boolean };
};

function renderDrafts(draft: DraftOverrides) {
	return render(MkNoteDraftsDialog, {
		props: { scheduled: false },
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
							scheduledAt: null,
							isActuallyScheduled: false,
							text: null,
							cw: null,
							user: { id: 'user-1', username: 'user-1', host: null },
							...draft,
						}],
					})),
				}),
			},
			directives: { tooltip: {}, panel: {}, 'click-anime': {} },
		},
	});
}

// The server draft delete button is icon-only; its label lives in a tooltip directive that is stubbed here.
function getDeleteButton(container: Element): HTMLButtonElement {
	const button = container.querySelector('.ti-trash')?.closest('button');
	if (button == null) throw new Error('delete button not found');
	return button;
}

test('emits deleted with the draft id after the server deletes the draft', async () => {
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: false });
	vi.mocked(os.apiWithDialog).mockResolvedValueOnce(undefined);
	const { container, emitted } = renderDrafts({ text: 'Dummy draft' });

	await fireEvent.click(getDeleteButton(container));

	await waitFor(() => expect(emitted().deleted).toEqual([['draft-1']]));
	expect(os.apiWithDialog).toHaveBeenCalledWith('notes/drafts/delete', { draftId: 'draft-1' });
	expect(paginatorReload).toHaveBeenCalledTimes(1);
});

test('does not emit deleted when the deletion is canceled', async () => {
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: true });
	const { container, emitted } = renderDrafts({ text: 'Dummy draft' });

	await fireEvent.click(getDeleteButton(container));

	await waitFor(() => expect(os.confirm).toHaveBeenCalledTimes(1));
	expect(os.apiWithDialog).not.toHaveBeenCalled();
	expect(emitted().deleted).toBeUndefined();
});

test('does not emit deleted when the server rejects the deletion', async () => {
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: false });
	vi.mocked(os.apiWithDialog).mockRejectedValueOnce({ code: 'NO_SUCH_NOTE_DRAFT', message: 'No such note draft.' });
	const { container, emitted } = renderDrafts({ text: 'Dummy draft' });

	await fireEvent.click(getDeleteButton(container));

	await waitFor(() => expect(os.apiWithDialog).toHaveBeenCalledTimes(1));
	expect(emitted().deleted).toBeUndefined();
	expect(paginatorReload).not.toHaveBeenCalled();
});

test('renders every line of a long MFM draft instead of a two-line summary', () => {
	const { getByText } = renderDrafts({
		text: '<center>Dummy title</center>\nFirst dummy line\nSecond dummy line\n$[position.y=-0.5 Shifted dummy]\n**Last dummy line**',
	});

	expect(getByText('Dummy title').style.textAlign).toBe('center');
	expect(getByText('First dummy line', { exact: false })).toBeTruthy();
	expect(getByText('Second dummy line', { exact: false })).toBeTruthy();
	expect(getByText('Shifted dummy')).toBeTruthy();
	expect(getByText('Last dummy line').tagName).toBe('B');
});

test('nyaizes the draft text when the author is a cat', () => {
	const { getByText } = renderDrafts({
		text: 'なでなで',
		user: { id: 'user-1', username: 'user-1', host: null, isCat: true },
	});

	expect(getByText('にゃでにゃで')).toBeTruthy();
});

test('keeps the draft text as written when the author is not a cat', () => {
	const { getByText, queryByText } = renderDrafts({ text: 'なでなで' });

	expect(getByText('なでなで')).toBeTruthy();
	expect(queryByText('にゃでにゃで')).toBeNull();
});

test('reveals and hides the body of a draft with a content warning', async () => {
	const { getByRole, getByText, queryByText } = renderDrafts({
		cw: '**Dummy warning**',
		text: '**Dummy hidden body**\nSecond hidden line',
	});

	expect(getByText('Dummy warning').tagName).toBe('B');
	expect(queryByText('Dummy hidden body')).toBeNull();

	await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts._cw.show) }));

	expect(getByText('Dummy hidden body').tagName).toBe('B');
	expect(getByText('Second hidden line', { exact: false })).toBeTruthy();
	expect(getByText('Dummy warning')).toBeTruthy();

	await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts._cw.hide) }));

	expect(queryByText('Dummy hidden body')).toBeNull();
});

test('reveals the body of a legacy draft with a content warning and nyaizes it for a cat account', async () => {
	miLocalStorage.setItem('drafts', JSON.stringify({
		'draft-1': { updatedAt: '2025-01-01T00:00:00Z', data: { useCw: true, cw: 'Legacy dummy warning', text: 'Legacy なでなで body' } },
	}));
	const { getByRole, getByText, queryByText } = renderDrafts({ text: 'Server dummy draft' });
	await fireEvent.mouseDown(getByRole('button', { name: i18n.ts._drafts.legacy }));

	expect(getByText('Legacy dummy warning')).toBeTruthy();
	expect(queryByText('Legacy にゃでにゃで body')).toBeNull();

	await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts._cw.show) }));

	expect(getByText('Legacy にゃでにゃで body')).toBeTruthy();
});

test('shows the hashtags saved with a draft in the form they are posted', () => {
	const { getByText } = renderDrafts({ text: 'Dummy body', hashtag: 'first #second' });

	expect(getByText('#first #second')).toBeTruthy();
});

test('keeps the hashtags visible while the body is folded behind a content warning', () => {
	const { getByText, queryByText } = renderDrafts({ cw: 'Dummy warning', text: 'Dummy hidden body', hashtag: 'dummy' });

	expect(getByText('#dummy')).toBeTruthy();
	expect(queryByText('Dummy hidden body')).toBeNull();
});

test('ignores a leftover content warning of a legacy draft that has it turned off', async () => {
	miLocalStorage.setItem('drafts', JSON.stringify({
		'draft-1': { updatedAt: '2025-01-01T00:00:00Z', data: { useCw: false, cw: 'Legacy unused warning', text: 'Legacy dummy body' } },
	}));
	const { getByRole, getByText, queryByText, queryByRole } = renderDrafts({ text: 'Server dummy draft' });
	await fireEvent.mouseDown(getByRole('button', { name: i18n.ts._drafts.legacy }));

	expect(getByText('Legacy dummy body')).toBeTruthy();
	expect(queryByText('Legacy unused warning')).toBeNull();
	expect(queryByRole('button', { name: new RegExp(i18n.ts._cw.show) })).toBeNull();
});
