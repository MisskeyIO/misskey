/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createApp } from 'vue';
import { useUploader } from '@/composables/use-uploader.js';
import { globalEvents } from '@/events.js';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { uploadFile, UploadAbortedError } from '@/utility/drive.js';

vi.mock('@/os.js', () => ({ alert: vi.fn() }));
vi.mock('@/i.js', () => {
	const account = { token: 'test-token', policies: { maxFileSizeMb: 1 } };
	return { $i: account, ensureSignin: () => account };
});
vi.mock('@/instance.js', () => ({ instance: { maxFileSize: 1024 * 1024 } }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { keepOriginalFilename: true } } }));
vi.mock('@/stream.js', () => ({}));
vi.mock('@/utility/misskey-api.js', () => ({ generateClientTransactionId: () => 'test-transaction' }));

const requests: MockXhr[] = [];
let unmount: (() => void) | undefined;

class MockXhr {
	status = 0;
	responseType = '';
	response: unknown = null;
	onload?: () => void;
	onerror?: () => void;
	ontimeout?: () => void;
	onabort?: () => void;
	upload: { onprogress?: (event: ProgressEvent) => void } = {};
	open = vi.fn();
	setRequestHeader = vi.fn();
	send = vi.fn<(data: FormData) => void>();

	constructor() {
		requests.push(this);
	}

	abort() {
		this.onabort?.();
	}

	respond(status: number, body: string) {
		this.status = status;
		// XMLHttpRequest returns null when a JSON response cannot be decoded.
		try {
			this.response = this.responseType === 'json' ? JSON.parse(body) : body;
		} catch {
			this.response = null;
		}
		this.onload?.();
	}
}

const audio = new File(['test audio'], 'audio.mp3', { type: 'audio/mpeg' });
const driveFile = { id: 'file-1', name: 'audio.mp3', type: 'audio/mpeg' };
const refusal = { error: { message: 'Upload temporarily blocked.', code: 'UPLOAD_BLOCKED', id: 'error-1' } };

function mountUploader() {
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
	return uploader;
}

beforeEach(() => {
	vi.stubGlobal('XMLHttpRequest', MockXhr);
	requests.length = 0;
	vi.mocked(os.alert).mockClear();
});

afterEach(() => {
	unmount?.();
	unmount = undefined;
	// Preserve globals installed by setup.unit.ts.
	vi.stubGlobal('XMLHttpRequest', originalXhr);
});

const originalXhr = XMLHttpRequest;

test.each([403, 429])('HTTP %i JSON preserves the API error and rejects with a reason', async status => {
	const { filePromise } = uploadFile(audio);
	const rejected = expect(filePromise).rejects.toThrow(`HTTP ${status}`);
	requests[0].respond(status, JSON.stringify(refusal));
	await rejected;
	expect(os.alert).toHaveBeenCalledExactlyOnceWith({
		type: 'error',
		title: i18n.ts.failedToUpload,
		text: 'Upload temporarily blocked.\nUPLOAD_BLOCKED\nerror-1',
	});
});

test.each([200, 403, 429])('HTTP %i HTML settles the upload and shows an error', async status => {
	const { filePromise } = uploadFile(audio);
	const rejected = expect(filePromise).rejects.toThrow(`HTTP ${status}`);
	requests[0].respond(status, '<html>Upload unavailable</html>');
	await rejected;
	expect(os.alert).toHaveBeenCalledExactlyOnceWith({
		type: 'error',
		title: i18n.ts.failedToUpload,
		text: status === 200 ? i18n.ts.somethingHappened : `HTTP ${status}`,
	});
});

test.each([
	['onerror', i18n.ts.serverIsDead],
	['ontimeout', i18n.ts.cannotUploadBecauseTimeout],
] as const)('%s settles the upload and shows an error', async (event, text) => {
	const { filePromise } = uploadFile(audio);
	const rejected = expect(filePromise).rejects.toThrow('Upload failed');
	requests[0][event]?.();
	await rejected;
	expect(os.alert).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: i18n.ts.failedToUpload, text });
});

test('canceling rejects with UploadAbortedError without displaying an alert', async () => {
	const { abort, filePromise } = uploadFile(audio);
	const rejected = expect(filePromise).rejects.toBeInstanceOf(UploadAbortedError);
	abort();
	await rejected;
	expect(os.alert).not.toHaveBeenCalled();
});

test('failed audio uploads settle, retain the file, and can be retried from the item menu', async () => {
	const uploader = mountUploader();
	uploader.addFiles([audio, new File(['more test audio'], 'second.mp3', { type: 'audio/mpeg' })]);
	const item = uploader.items.value[0];
	expect(item.preprocessedFile).toBeUndefined();
	expect(item.preprocessing).toBe(false);

	const batch = uploader.upload();
	await uploader.upload();
	expect(requests).toHaveLength(1);
	expect(requests[0].open).toHaveBeenCalledWith('POST', expect.stringMatching(/\/drive\/files\/create$/), true);
	expect(requests[0].setRequestHeader).not.toHaveBeenCalledWith('Content-Type', expect.anything());
	const form = requests[0].send.mock.calls[0][0];
	expect([...form.entries()]).toEqual([
		['force', 'true'],
		['file', audio],
		['name', 'audio.mp3'],
		['isSensitive', 'false'],
	]);

	requests[0].upload.onprogress?.(new ProgressEvent('progress', { lengthComputable: true, loaded: 5, total: 10 }));
	expect(item.progress).toEqual({ max: 10, value: 5 });
	requests[0].respond(429, JSON.stringify(refusal));
	await expect(batch).resolves.toBeUndefined();
	expect(requests).toHaveLength(1);
	expect(item).toMatchObject({ uploaded: null, uploadFailed: true, uploading: false, abort: null, progress: null });
	expect(uploader.readyForUpload.value).toBe(true);

	const retry = uploader.getMenu(item).find(entry => entry != null && 'icon' in entry && entry.icon === 'ti ti-upload');
	if (!retry || !('action' in retry)) throw new Error('Upload menu action is missing');
	const click = new MouseEvent('click');
	retry.action(click);
	requests[1].respond(403, '<html>Upload unavailable</html>');
	await vi.waitFor(() => expect(item).toMatchObject({ uploadFailed: true, uploading: false, abort: null, progress: null }));

	const created = vi.fn();
	const uploaded = vi.fn();
	globalEvents.once('driveFileCreated', created);
	uploader.events.on('itemUploaded', uploaded);
	retry.action(click);
	expect(requests).toHaveLength(3);
	requests[2].respond(200, JSON.stringify(driveFile));
	await vi.waitFor(() => expect(uploaded).toHaveBeenCalledExactlyOnceWith({ item }));
	expect(item).toMatchObject({ uploaded: driveFile, uploadFailed: false, uploading: false, abort: null });
	expect(created).toHaveBeenCalledExactlyOnceWith(driveFile);
});
