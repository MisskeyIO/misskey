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
import { selectDriveFolder } from '@/utility/drive.js';
import { misskeyApi } from '@/utility/misskey-api.js';

vi.mock('@/os.js', () => ({
	contextMenu: vi.fn(),
	popupMenu: vi.fn(),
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

const files = ['file-1', 'file-2', 'file-3'].map(id => ({
	id,
	name: 'photo.jpg',
	type: 'image/jpeg',
	size: 100,
	folderId: null,
	createdAt: '2026-01-01T00:00:00.000Z',
}));
const destination = { id: 'folder-1' } as entities.DriveFolder;
const root = document.createElement('div');
const onChangeSelectedFiles = vi.fn<(files: entities.DriveFile[]) => void>();
let unmount: (() => void) | undefined;

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(misskeyApi).mockImplementation(async endpoint => {
		if (endpoint === 'drive/files') return files;
		if (endpoint === 'drive/files/update') return { ...files[0], folderId: destination.id };
		if (endpoint === 'drive/folders') return [];
		return undefined;
	});
	vi.mocked(selectDriveFolder).mockResolvedValue({ canceled: false, folders: [destination] });
});

afterEach(() => {
	unmount?.();
	unmount = undefined;
});

function fileTile(id: string) {
	return root.querySelector<HTMLElement>(`[data-scroll-anchor="${id}"]`);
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

function moveButton() {
	return root.querySelector('button:has(.ti-folder-symlink)') as HTMLButtonElement;
}

function contextMenuMove(id: string) {
	const event = new PointerEvent('contextmenu', { bubbles: true });
	const tile = fileTile(id);
	assert(tile);
	tile.dispatchEvent(event);
	const call = vi.mocked(os.contextMenu).mock.lastCall;
	assert(call);
	const [items] = call;
	const move = items.find((item: MenuItem) => 'icon' in item && item.icon === 'ti ti-folder-symlink');
	if (move == null || !('action' in move)) throw new Error('Missing move action');
	return move.action(event);
}

test('moving from a selected file menu moves all selected files and updates the drive', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	await contextMenuMove('file-1');

	expect(misskeyApi).toHaveBeenCalledWith('drive/files/move-bulk', {
		fileIds: ['file-1', 'file-2'],
		folderId: destination.id,
	});
	await vi.waitFor(() => {
		expect(fileTile('file-1')).toBeNull();
		expect(fileTile('file-2')).toBeNull();
	});
	expect(fileTile('file-3')).not.toBeNull();
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([]);
});

test('the footer and file menu share one move while the picker and request are pending', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	const picker = Promise.withResolvers<Awaited<ReturnType<typeof selectDriveFolder>>>();
	vi.mocked(selectDriveFolder).mockReturnValueOnce(picker.promise);

	moveButton().click();
	await contextMenuMove('file-2');
	expect(selectDriveFolder).toHaveBeenCalledOnce();
	expect(moveButton().disabled).toBe(true);

	const request = Promise.withResolvers<void>();
	vi.mocked(misskeyApi).mockReturnValueOnce(request.promise);
	picker.resolve({ canceled: false, folders: [destination] });
	await vi.waitFor(() => expect(misskeyApi).toHaveBeenCalledWith('drive/files/move-bulk', {
		fileIds: ['file-1', 'file-2'],
		folderId: destination.id,
	}));
	await contextMenuMove('file-2');
	expect(selectDriveFolder).toHaveBeenCalledOnce();
	expect(moveButton().disabled).toBe(true);

	selectFile('file-3');
	request.resolve();
	await vi.waitFor(() => expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'file-3' })]));
	expect(misskeyApi).not.toHaveBeenCalledWith('drive/files/update', expect.anything());
	expect(moveButton().disabled).toBe(false);
});

test('canceling the picker or failing the request preserves selection for retry', async () => {
	await mountDrive();
	selectFile('file-1');
	selectFile('file-2');
	await nextTick();

	vi.mocked(selectDriveFolder).mockResolvedValueOnce({ canceled: true, folders: undefined });
	await contextMenuMove('file-2');
	expect(misskeyApi).not.toHaveBeenCalledWith('drive/files/move-bulk', expect.anything());
	expect(moveButton().disabled).toBe(false);

	const error = new Error('Move failed');
	vi.mocked(misskeyApi).mockRejectedValueOnce(error);
	await contextMenuMove('file-2');
	expect(os.apiErrorHandler).toHaveBeenCalledWith(error, 'drive/files/move-bulk');
	expect(fileTile('file-1')).not.toBeNull();
	expect(fileTile('file-2')).not.toBeNull();
	expect(moveButton().disabled).toBe(false);

	await contextMenuMove('file-2');
	await vi.waitFor(() => {
		expect(fileTile('file-1')).toBeNull();
		expect(fileTile('file-2')).toBeNull();
	});
});

test('the menu for an unselected file still moves that file alone', async () => {
	await mountDrive();
	selectFile('file-2');
	selectFile('file-3');
	await nextTick();

	await contextMenuMove('file-1');

	expect(misskeyApi).toHaveBeenCalledWith('drive/files/update', { fileId: 'file-1', folderId: destination.id });
	expect(misskeyApi).not.toHaveBeenCalledWith('drive/files/move-bulk', expect.anything());
});

test('a failed second batch leaves only the files that still need to move selected', async () => {
	const manyFiles = Array.from({ length: 101 }, (_, index) => ({ ...files[0], id: `file-${index + 1}` }));
	vi.mocked(misskeyApi).mockResolvedValueOnce([]).mockResolvedValueOnce(manyFiles);
	await mountDrive();
	for (const file of manyFiles) selectFile(file.id);
	await nextTick();

	const error = new Error('Move failed');
	vi.mocked(misskeyApi).mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
	await contextMenuMove('file-1');

	expect(misskeyApi).toHaveBeenCalledWith('drive/files/move-bulk', {
		fileIds: manyFiles.slice(0, 100).map(file => file.id),
		folderId: destination.id,
	});
	expect(misskeyApi).toHaveBeenLastCalledWith('drive/files/move-bulk', {
		fileIds: ['file-101'],
		folderId: destination.id,
	});
	expect(os.apiErrorHandler).toHaveBeenCalledWith(error, 'drive/files/move-bulk');
	expect(onChangeSelectedFiles).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'file-101' })]);
	await vi.waitFor(() => expect(fileTile('file-1')).toBeNull());
	expect(fileTile('file-101')).not.toBeNull();
});
