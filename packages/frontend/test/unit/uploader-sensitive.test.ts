/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type * as Misskey from 'misskey-js';
import { useUploader } from '@/composables/use-uploader.js';
import type { UploaderItem } from '@/composables/use-uploader.js';
import type { MenuButton, MenuItem, MenuSwitch } from '@/types/menu.js';
import MkPostFormAttaches from '@/components/MkPostFormAttaches.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const account = vi.hoisted(() => ({
	token: 'test-token',
	alwaysMarkNsfw: false,
	policies: { maxFileSizeMb: 1, alwaysMarkNsfw: false },
}));

vi.mock('@/os.js', () => ({ alert: vi.fn(), popupMenu: vi.fn(() => Promise.resolve()) }));
vi.mock('@/i.js', () => ({ $i: account, ensureSignin: () => account }));
vi.mock('@/instance.js', () => ({ instance: { maxFileSize: 1024 * 1024 } }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { keepOriginalFilename: true } } }));
vi.mock('@/stream.js', () => ({}));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn(), generateClientTransactionId: () => 'test-transaction' }));
vi.mock('@/components/MkDriveFileThumbnail.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkDraggable.vue', async () => {
	const { defineComponent, h } = await import('vue');
	return {
		default: defineComponent({
			props: { modelValue: { type: Array, required: true } },
			setup: (props, { slots }) => () => h('div', props.modelValue.map(item => slots.default?.({ item }))),
		}),
	};
});

const sent: FormData[] = [];
let unmount: (() => void) | undefined;

class MockXhr {
	status = 0;
	responseType = '';
	response: unknown = null;
	onload?: () => void;
	onabort?: () => void;
	upload = {};
	open() {}
	setRequestHeader() {}
	send(data: FormData) {
		sent.push(data);
		this.status = 200;
		this.response = { id: 'file-1', name: 'image.gif', type: 'image/gif' };
		queueMicrotask(() => this.onload?.());
	}
	abort() {
		this.onabort?.();
	}
}

const originalXhr = XMLHttpRequest;

function setAccount(userDefault: boolean, roleForced: boolean) {
	account.alwaysMarkNsfw = userDefault;
	account.policies.alwaysMarkNsfw = roleForced;
}

function addImage() {
	let uploader: ReturnType<typeof useUploader> | undefined;
	const app = createApp({
		setup() {
			uploader = useUploader();
			return () => null;
		},
	});
	app.mount(document.createElement('div'));
	unmount = () => app.unmount();
	if (!uploader) throw new Error('Uploader did not mount');
	uploader.addFiles([new File(['GIF89a'], 'image.gif', { type: 'image/gif' })]);
	return { uploader, item: uploader.items.value[0] };
}

function sensitiveSwitch(uploader: ReturnType<typeof useUploader>, item: UploaderItem): MenuSwitch {
	const entry = uploader.getMenu(item).find((menuItem): menuItem is MenuSwitch => !(menuItem instanceof Promise) && menuItem.type === 'switch');
	if (!entry) throw new Error('Sensitive switch is missing from the uploader menu');
	return entry;
}

function isDisabled(entry: MenuSwitch): boolean {
	return typeof entry.disabled === 'object' ? entry.disabled.value : entry.disabled ?? false;
}

async function uploadAndGetForm(uploader: ReturnType<typeof useUploader>) {
	await uploader.upload();
	expect(sent).toHaveLength(1);
	return [...sent[0].entries()].filter(([key]) => key === 'isSensitive' || key === 'ignoreAlwaysMarkNsfw');
}

beforeEach(() => {
	vi.stubGlobal('XMLHttpRequest', MockXhr);
	sent.length = 0;
});

afterEach(() => {
	unmount?.();
	unmount = undefined;
	vi.stubGlobal('XMLHttpRequest', originalXhr);
	setAccount(false, false);
});

describe('uploader sensitive switch with the user default (alwaysMarkNsfw) on', () => {
	beforeEach(() => setAccount(true, false));

	test('starts sensitive but stays switchable', () => {
		const { uploader, item } = addImage();
		expect(item.isSensitive).toBe(true);

		const entry = sensitiveSwitch(uploader, item);
		expect(isDisabled(entry)).toBe(false);
		expect(entry.ref.value).toBe(true);

		entry.ref.value = false;
		expect(item.isSensitive).toBe(false);
		expect(entry.ref.value).toBe(false);
	});

	test('uploading after unmarking asks the server to honor isSensitive: false', async () => {
		const { uploader, item } = addImage();
		sensitiveSwitch(uploader, item).ref.value = false;

		expect(await uploadAndGetForm(uploader)).toEqual([
			['isSensitive', 'false'],
			['ignoreAlwaysMarkNsfw', 'true'],
		]);
	});

	test('uploading without unmarking keeps the file sensitive', async () => {
		const { uploader } = addImage();

		expect(await uploadAndGetForm(uploader)).toEqual([
			['isSensitive', 'true'],
		]);
	});
});

describe('uploader sensitive switch with the role policy (alwaysMarkNsfw) on', () => {
	test.each([false, true])('is locked on (user default: %s)', async userDefault => {
		setAccount(userDefault, true);
		const { uploader, item } = addImage();
		expect(item.isSensitive).toBe(true);

		const entry = sensitiveSwitch(uploader, item);
		expect(isDisabled(entry)).toBe(true);

		entry.ref.value = false;
		expect(entry.ref.value).toBe(true);
		expect(item.isSensitive).toBe(true);

		expect(await uploadAndGetForm(uploader)).toEqual([
			['isSensitive', 'true'],
		]);
	});
});

describe('uploader sensitive switch with neither setting on', () => {
	test('starts off, toggles both ways, and never sends ignoreAlwaysMarkNsfw', async () => {
		const { uploader, item } = addImage();
		expect(item.isSensitive).toBe(false);

		const entry = sensitiveSwitch(uploader, item);
		expect(isDisabled(entry)).toBe(false);
		entry.ref.value = true;
		expect(item.isSensitive).toBe(true);
		entry.ref.value = false;
		expect(item.isSensitive).toBe(false);

		expect(await uploadAndGetForm(uploader)).toEqual([
			['isSensitive', 'false'],
		]);
	});
});

describe('attached file sensitive toggle', () => {
	test('shows an error dialog and keeps the flag when the update fails', async () => {
		vi.mocked(misskeyApi).mockRejectedValueOnce(new Error('update failed'));
		const file = { id: 'file-1', name: 'image.png', type: 'image/png', isSensitive: false } as Misskey.entities.DriveFile;
		const onChangeSensitive = vi.fn();
		const container = document.createElement('div');
		const app = createApp({ render: () => h(MkPostFormAttaches, { modelValue: [file], onChangeSensitive }) });
		app.mount(container);
		unmount = () => app.unmount();

		container.querySelector<HTMLElement>('[role="button"]')!.click();
		await nextTick();
		const menu = vi.mocked(os.popupMenu).mock.calls[0][0] as MenuItem[];
		const entry = menu.find((menuItem): menuItem is MenuButton => !(menuItem instanceof Promise) && 'icon' in menuItem && menuItem.icon === 'ti ti-eye-exclamation');
		entry!.action(new PointerEvent('click'));

		await vi.waitFor(() => expect(os.alert).toHaveBeenCalledWith({ type: 'error', title: 'Error', text: 'update failed' }));
		expect(onChangeSensitive).not.toHaveBeenCalled();
	});
});
