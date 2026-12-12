/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { createApp, h, nextTick, ref } from 'vue';
import type { entities } from 'misskey-js';
import type { MenuItem } from '@/types/menu.js';
import MkDrive from '@/components/MkDrive.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { globalEvents } from '@/events.js';

vi.mock('@/os.js', () => ({
	contextMenu: vi.fn(),
	popupMenu: vi.fn(),
	inputText: vi.fn(),
	promiseDialog: vi.fn((promise: Promise<void>, _onSuccess, onFailure) => {
		promise.catch(onFailure);
		return promise;
	}),
	apiErrorHandler: vi.fn(),
}));
vi.mock('@/utility/drive.js', () => ({ selectDriveFolder: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/stream.js', () => ({
	useStream: () => ({ useChannel: () => ({ on: vi.fn(), dispose: vi.fn() }) }),
}));
vi.mock('@/utility/achievements.js', () => ({ claimAchievement: vi.fn() }));
vi.mock('@/preferences.js', () => ({ prefer: { s: {}, r: { enableInfiniteScroll: ref(false) } } }));
vi.mock('@/components/MkDrive.folder.vue', () => ({ default: {} }));
vi.mock('@/components/MkDrive.navFolder.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkDriveFileThumbnail.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/global/MkA.vue', () => ({ default: { render: () => null } }));
vi.mock('@/i.js', () => ({ $i: null }));

const files = ['file-1', 'file-2', 'file-3'].map((id): entities.DriveFile => ({
	id,
	createdAt: '2026-01-01T00:00:00.000Z',
	name: `${id}.jpg`,
	type: 'image/jpeg',
	md5: '00000000000000000000000000000000',
	size: 100,
	isSensitive: false,
	blurhash: null,
	properties: {},
	url: `https://example.com/${id}.jpg`,
	thumbnailUrl: null,
	comment: null,
	folderId: null,
	userId: 'user-1',
}));
const root = document.createElement('div');
const onChangeSelectedFiles = vi.fn<(files: entities.DriveFile[]) => void>();
let unmount: (() => void) | undefined;

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(misskeyApi).mockImplementation(async (endpoint, params) => {
		if (endpoint === 'drive/files') return files;
		if (endpoint === 'drive/files/update') {
			const { fileId, name } = params as { fileId: string; name: string };
			const file = files.find(f => f.id === fileId);
			assert(file);
			return { ...file, name };
		}
		if (endpoint === 'drive/folders') return [];
		return undefined;
	});
	vi.mocked(os.inputText).mockResolvedValue({ canceled: false, result: 'renamed.jpg' });
});

afterEach(() => {
	unmount?.();
	unmount = undefined;
});

function fileTile(id: string) {
	return root.querySelector<HTMLElement>(`[data-scroll-anchor="${id}"]`);
}

function displayedName(id: string) {
	return fileTile(id)?.textContent?.replace(/\s+/g, '');
}

async function mountDrive() {
	const app = createApp(MkDrive, { onChangeSelectedFiles });
	app.component('MkStickyContainer', (_, { slots }) => h('div', [slots.header?.(), slots.default?.(), slots.footer?.()]));
	app.component('MkTip', () => null);
	app.component('MkLoading', () => null);
	app.directive('appear', {});
	app.directive('anim', {});
	app.mount(root);
	unmount = () => app.unmount();
	await vi.waitFor(() => expect(fileTile('file-3')).not.toBeNull());
}

function selectFile(id: string) {
	const tile = fileTile(id);
	assert(tile);
	tile.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
}

function renameButton() {
	return root.querySelector('button:has(.ti-forms)') as HTMLButtonElement;
}

function moveButton() {
	return root.querySelector('button:has(.ti-folder-symlink)') as HTMLButtonElement;
}

function contextMenuRename(id: string) {
	const event = new PointerEvent('contextmenu', { bubbles: true });
	const tile = fileTile(id);
	assert(tile);
	tile.dispatchEvent(event);
	const call = vi.mocked(os.contextMenu).mock.lastCall;
	assert(call);
	const [items] = call;
	const rename = items.find((item: MenuItem) => 'icon' in item && item.icon === 'ti ti-forms');
	if (rename == null || !('action' in rename)) throw new Error('Missing rename action');
	return rename.action(event);
}

function updateCalls() {
	return vi.mocked(misskeyApi).mock.calls.filter(([endpoint]) => endpoint === 'drive/files/update');
}

test('renaming from a selected file menu renames every selected file and updates the drive', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	await contextMenuRename('file-2');

	expect(os.inputText).toHaveBeenCalledOnce();
	expect(os.inputText).toHaveBeenCalledWith(expect.objectContaining({ default: 'file-2.jpg' }));
	expect(updateCalls()).toEqual([
		['drive/files/update', { fileId: 'file-1', name: 'renamed.jpg' }],
		['drive/files/update', { fileId: 'file-2', name: 'renamed.jpg' }],
	]);
	await vi.waitFor(() => {
		expect(displayedName('file-1')).toBe('renamed.jpg');
		expect(displayedName('file-2')).toBe('renamed.jpg');
	});
	expect(displayedName('file-3')).toBe('file-3.jpg');
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([]);
});

test('the footer button renames the selection using the first selected name as the default', async () => {
	await mountDrive();
	selectFile('file-3');
	selectFile('file-1');
	await nextTick();

	renameButton().click();

	await vi.waitFor(() => expect(updateCalls()).toHaveLength(2));
	expect(os.inputText).toHaveBeenCalledWith(expect.objectContaining({ default: 'file-3.jpg' }));
	expect(updateCalls().map(([, params]) => params)).toEqual([
		{ fileId: 'file-3', name: 'renamed.jpg' },
		{ fileId: 'file-1', name: 'renamed.jpg' },
	]);
	await vi.waitFor(() => expect(renameButton().disabled).toBe(true));
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([]);
});

test('the menu for an unselected file still renames that file alone', async () => {
	await mountDrive();
	selectFile('file-2');
	selectFile('file-3');
	await nextTick();

	await contextMenuRename('file-1');

	await vi.waitFor(() => expect(displayedName('file-1')).toBe('renamed.jpg'));
	expect(os.inputText).toHaveBeenCalledWith(expect.objectContaining({ default: 'file-1.jpg' }));
	expect(updateCalls()).toEqual([['drive/files/update', { fileId: 'file-1', name: 'renamed.jpg' }]]);
	expect(displayedName('file-2')).toBe('file-2.jpg');
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([
		expect.objectContaining({ id: 'file-2' }),
		expect.objectContaining({ id: 'file-3' }),
	]);
});

test('a failed rename of an unselected file is reported', async () => {
	await mountDrive();

	const error = new Error('Invalid file name');
	vi.mocked(misskeyApi).mockRejectedValueOnce(error);
	await contextMenuRename('file-1');

	await vi.waitFor(() => expect(os.apiErrorHandler).toHaveBeenCalledWith(error, 'drive/files/update'));
	expect(displayedName('file-1')).toBe('file-1.jpg');
});

test('canceling the name dialog changes nothing and keeps the selection', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	vi.mocked(os.inputText).mockResolvedValueOnce({ canceled: true, result: undefined });
	await contextMenuRename('file-1');

	expect(updateCalls()).toHaveLength(0);
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([
		expect.objectContaining({ id: 'file-1' }),
		expect.objectContaining({ id: 'file-2' }),
	]);
	expect(renameButton().disabled).toBe(false);
});

test('the footer and file menu share one rename while the dialog and requests are pending', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	const dialog = Promise.withResolvers<{ canceled: false; result: string }>();
	vi.mocked(os.inputText).mockReturnValueOnce(dialog.promise);

	renameButton().click();
	await contextMenuRename('file-2');
	expect(os.inputText).toHaveBeenCalledOnce();
	await nextTick();
	expect(renameButton().disabled).toBe(true);
	expect(moveButton().disabled).toBe(true);

	const request = Promise.withResolvers<entities.DriveFile>();
	vi.mocked(misskeyApi).mockReturnValueOnce(request.promise);
	dialog.resolve({ canceled: false, result: 'renamed.jpg' });
	await vi.waitFor(() => expect(updateCalls()).toHaveLength(1));
	await contextMenuRename('file-1');
	renameButton().click();
	expect(os.inputText).toHaveBeenCalledOnce();

	request.resolve({ ...files[0], name: 'renamed.jpg' });
	await vi.waitFor(() => expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([]));
	expect(updateCalls()).toHaveLength(2);
	expect(os.inputText).toHaveBeenCalledOnce();
});

test('a failure part way through reports the error and leaves only unrenamed files selected', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	selectFile('file-3');
	await nextTick();

	const error = new Error('Invalid file name');
	vi.mocked(misskeyApi)
		.mockResolvedValueOnce({ ...files[0], name: 'renamed.jpg' })
		.mockRejectedValueOnce(error);
	await contextMenuRename('file-1');

	expect(os.apiErrorHandler).toHaveBeenCalledWith(error, 'drive/files/update');
	expect(updateCalls().map(([, params]) => params)).toEqual([
		{ fileId: 'file-1', name: 'renamed.jpg' },
		{ fileId: 'file-2', name: 'renamed.jpg' },
	]);
	await vi.waitFor(() => expect(displayedName('file-1')).toBe('renamed.jpg'));
	expect(displayedName('file-2')).toBe('file-2.jpg');
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([
		expect.objectContaining({ id: 'file-2', name: 'file-2.jpg' }),
		expect.objectContaining({ id: 'file-3', name: 'file-3.jpg' }),
	]);
	expect(renameButton().disabled).toBe(false);
});

test('an update to a selected file in place refreshes the selected file', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	globalEvents.emit('driveFilesUpdated', [{ ...files[1], name: 'edited.jpg' }]);

	await vi.waitFor(() => expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([
		expect.objectContaining({ id: 'file-1', name: 'file-1.jpg' }),
		expect.objectContaining({ id: 'file-2', name: 'edited.jpg' }),
	]));
	expect(displayedName('file-2')).toBe('edited.jpg');
});
