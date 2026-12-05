/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { nextTick } from 'vue';
import * as os from '@/os.js';
import MkEmojiPickerWindow from '@/components/MkEmojiPickerWindow.vue';

vi.mock('insert-text-at-cursor', () => ({
	default: (textarea: HTMLTextAreaElement, emoji: string) => textarea.setRangeText(emoji),
}));
vi.mock('@/utility/please-login.js', () => ({}));
vi.mock('@/utility/show-moved-dialog.js', () => ({}));
vi.mock('@/store', () => ({ store: {} }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/preferences.js', async () => {
	const { ref } = await import('vue');
	return { prefer: { r: { emojiPalettes: ref([]) } } };
});
vi.mock('@/components/MkPostFormDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkWaitingDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkPageWindow.vue', () => ({ default: {} }));
vi.mock('@/components/MkToast.vue', () => ({ default: {} }));
vi.mock('@/components/MkDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkPopupMenu.vue', () => ({ default: {} }));
vi.mock('@/components/MkContextMenu.vue', () => ({ default: {} }));
vi.mock('@/components/MkEmojiPickerWindow.vue', () => ({ default: {} }));

const host = document.createElement('div');
const anchor = document.createElement('button');

beforeEach(() => {
	host.append(anchor);
	document.body.append(host);
});

afterEach(async () => {
	for (const picker of os.popups.value) picker.events.closed();
	await nextTick();
	host.replaceChildren();
	host.remove();
	vi.restoreAllMocks();
});

function appendTextarea() {
	const textarea = document.createElement('textarea');
	host.append(textarea);
	return textarea;
}

async function openPicker(textarea: HTMLTextAreaElement) {
	await os.openEmojiPicker(anchor, {}, textarea);
	expect(os.popups.value).toHaveLength(1);
	const [picker] = os.popups.value;
	expect(picker.component).toBe(MkEmojiPickerWindow);
	return picker;
}

test('opening the shared picker from another form changes its insertion target', async () => {
	const first = appendTextarea();
	const second = appendTextarea();
	const picker = await openPicker(first);

	expect(await openPicker(second)).toBe(picker);
	picker.events.chosen('⭐');

	expect(first.value).toBe('');
	expect(second.value).toBe('⭐');
});

test('the picker does not insert into a detached textarea', async () => {
	const textarea = appendTextarea();
	const picker = await openPicker(textarea);
	textarea.remove();

	picker.events.chosen('⭐');

	expect(textarea.value).toBe('');
});

test('closing the picker removes its focus listener and permits reopening', async () => {
	const addListener = vi.spyOn(document, 'addEventListener');
	const removeListener = vi.spyOn(document, 'removeEventListener');
	const first = appendTextarea();
	const picker = await openPicker(first);

	const second = appendTextarea();
	second.focus();
	picker.events.chosen('⭐');
	expect(first.value).toBe('');
	expect(second.value).toBe('⭐');

	const focusCalls = addListener.mock.calls.filter(([event]) => event === 'focus');
	expect(focusCalls).toHaveLength(1);
	expect(focusCalls[0]).toEqual(['focus', expect.any(Function), true]);
	picker.events.closed();
	expect(removeListener).toHaveBeenCalledWith(...focusCalls[0]);
	await nextTick();
	expect(os.popups.value).toHaveLength(0);

	const reopened = await openPicker(first);
	expect(reopened.id).not.toBe(picker.id);
	reopened.events.chosen('⭐');
	expect(first.value).toBe('⭐');
});
