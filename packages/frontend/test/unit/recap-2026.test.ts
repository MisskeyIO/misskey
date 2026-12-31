/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { attachRecap, mediaName, recapAvatarUrls, recapContext, recapPortrait } from '@/utility/recap-2026.js';

const current = { id: 'user-1', username: 'sample', token: 'native-session' };
const origin = 'https://worker.' + window.location.hostname;
const context = { subject: 's'.repeat(43), origin, serverTime: 0, closesAt: 60000 };
const png = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 32, 0, 0, 0, 32, 8, 6, 0, 0, 0, 1, 1, 1])], { type: 'image/png' });
const media = { blob: png, text: 'sample', alt: 'sample' };
const login = vi.fn(async () => true);

function mount(settings = context) {
	const frame = { src: '', removeAttribute: vi.fn() } as unknown as HTMLIFrameElement;
	const sender = {} as Window;
	Object.defineProperty(frame, 'contentWindow', { value: sender });
	const account = vi.fn(() => current);
	const approve = vi.fn(async () => true);
	const file = { id: 'file-1', userId: current.id };
	const upload = vi.fn(async () => file);
	const compose = vi.fn();
	const connected = vi.fn();
	const unavailable = vi.fn();
	const expire = vi.fn();
	const shutdown = attachRecap(settings, {
		frame, account, maxBytes: 100, maxText: 140, portrait: async () => null,
		approve, upload, compose, expire, connected, unavailable, login,
	});
	const message = vi.fn();
	const port = { onmessage: null, postMessage: message, close: vi.fn() } as unknown as MessagePort;

	function connect(from = origin, source = sender) {
		const event = new window.MessageEvent('message', { data: 'recap-2026', origin: from });
		Object.defineProperties(event, { ports: { value: [port] }, source: { value: source } });
		window.dispatchEvent(event);
	}

	async function invoke(action: string, n = 1, values: Record<string, unknown> = {}) {
		await port.onmessage?.(new window.MessageEvent('message', { data: { action, n, ...values } }));
		return message.mock.calls.at(-1)?.[0];
	}

	return { connect, invoke, account, approve, upload, compose, connected, unavailable, expire, shutdown, port, message };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});
describe('recap avatar', () => {
	const proxy = 'https://media.example.invalid';
	const source = 'files.example.invalid/folder/photo%20test.jpg?size=512&version=2';
	const encoded = encodeURIComponent(source);
	const expected = window.location.origin + '/proxy/image/' + encoded + '?avatar=1&origin=1';
	test.each([
		proxy + '/avatar/' + encoded + '?avatar=1',
		proxy + '/image/' + encoded + '?static=1',
		proxy + '/static/' + encodeURIComponent('https://' + source),
		proxy + '/image.webp?url=' + encodeURIComponent('https://' + source) + '&avatar=1',
		proxy + '/' + encoded + '?avatar=1',
		'/proxy/avatar/' + encoded + '?avatar=1',
		window.location.origin + '/proxy/image/' + encoded + '?avatar=1&origin=1',
		'https://' + source,
	])('uses the source once for %s', avatar => {
		expect(recapAvatarUrls(avatar, proxy)).toEqual([expected + '&static=1', expected]);
	});
	test('preserves identicons and does not unwrap an unrelated host', () => {
		for (const avatar of ['/identicon/sample', proxy + '.example.invalid/avatar/file?url=unrelated']) {
			const request = new URL(recapAvatarUrls(avatar, proxy)[0]);
			expect(request.origin).toBe(window.location.origin);
			expect(decodeURIComponent(request.pathname.slice('/proxy/image/'.length))).toBe(new URL(avatar, window.location.origin).href.replace(/^https:\/\//, ''));
		}
	});
	test('tries another conversion on decode failure and returns only a cropped PNG', async () => {
		const decode = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(undefined);
		const drawImage = vi.fn();
		const seen: string[] = [];
		vi.stubGlobal('Image', class {
			naturalWidth = 600;
			naturalHeight = 400;
			decode = decode;
			set src(value: string) { seen.push(value); }
			removeAttribute = vi.fn();
		});
		vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
		vi.spyOn(window.HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AAAA');
		expect(await recapPortrait(proxy + '/avatar/' + encoded, proxy)).toBe('data:image/png;base64,AAAA');
		expect(seen).toEqual([expected + '&static=1', expected]);
		expect(drawImage).toHaveBeenCalledWith(expect.anything(), 100, 0, 400, 400, 0, 0, 384, 384);
	});
	test('keeps malformed and stalled images within the profile deadline', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('Image', class {
			decode = () => new Promise<void>(() => {});
			removeAttribute = vi.fn();
		});
		expect(await recapPortrait(proxy + '/avatar/%XY', proxy)).toBeNull();
		const stalled = recapPortrait(proxy + '/avatar/' + encoded, proxy);
		await vi.advanceTimersByTimeAsync(8000);
		expect(await stalled).toBeNull();
	});
});

describe('year in review frame', () => {
	test('stays connected for the full campaign without a 32-bit timer overflow', async () => {
		vi.useFakeTimers();
		const settings = { ...context, closesAt: 60 * 86400000 };
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(settings))));
		expect(await recapContext(current.token, 'request-1', new AbortController().signal)).toEqual(settings);
		const viewer = mount(settings);
		viewer.connect();
		vi.advanceTimersByTime(settings.closesAt - 1);
		expect(viewer.expire).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(viewer.expire).toHaveBeenCalledOnce();
		viewer.shutdown();
	});

	test('uses a native authenticated GET, with no credentials in the URL or redirects', async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(context)));
		vi.stubGlobal('fetch', fetch);
		const signal = new AbortController().signal;
		expect(await recapContext(current.token, 'request-1', signal)).toEqual(context);
		expect(fetch).toHaveBeenCalledWith('/api/recap/2026', expect.objectContaining({
			method: 'GET', cache: 'no-store', redirect: 'error', credentials: 'omit', signal,
			headers: { Authorization: 'Bearer native-session', 'X-Client-Transaction-Id': 'request-1' },
		}));
		for (const url of ['https://other.invalid', origin + '/path', 'http://worker.example.invalid']) {
			fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ...context, origin: url })));
			await expect(recapContext(current.token, 'request-1', signal)).rejects.toThrow();
		}
		fetch.mockResolvedValueOnce(new Response(null, { status: 410 }));
		expect(await recapContext(current.token, 'request-1', signal)).toBeNull();
	});
	test('validates the file before asking for confirmation', async () => {
		expect(await mediaName(media, 100, 140)).toBe('year-2026.png');
		expect(await mediaName(media, 10, 140)).toBeNull();
		expect(await mediaName({ ...media, blob: new Blob([new Uint8Array(100)], { type: 'image/png' }) }, 100, 140)).toBeNull();
		expect(await mediaName({ ...media, blob: new Blob(['0000ftypisom' + ' '.repeat(40)], { type: 'video/mp4' }) }, 100, 140)).toBe('year-2026.mp4');
	});
	test('checks both window and origin, and never returns a native token, account ID or file ID', async () => {
		const host = mount();
		try {
			host.connect('https://unrelated.example.invalid');
			host.connect(origin, {} as Window);
			expect(host.connected).not.toHaveBeenCalled();
			host.connect();
			host.connect();
			expect(host.connected).toHaveBeenCalledOnce();
			expect(await host.invoke('owner')).toEqual({ n: 1, value: { subject: context.subject } });
			expect(await host.invoke('profile', 2)).toEqual({ n: 2, value: { handle: '@sample', icon: null } });
			expect(await host.invoke('compose', 3, media)).toEqual({ n: 3, value: true });
			expect(host.approve).toHaveBeenCalledOnce();
			expect(host.upload).toHaveBeenCalledOnce();
			expect(host.compose).toHaveBeenCalledWith({ id: 'file-1', userId: 'user-1' }, media.text);
			expect(JSON.stringify(host.message.mock.calls)).not.toMatch(/native-session|user-1|file-1/);
		} finally {
			host.shutdown();
		}
	});
	test('blocks unapproved media, duplicate uploads, and stale accounts during approval', async () => {
		const host = mount();
		try {
			host.connect();
			host.approve.mockResolvedValueOnce(false);
			expect((await host.invoke('compose', 1, media)).value).toBe(false);
			expect((await host.invoke('compose', 2, { ...media, text: 'x'.repeat(141) })).error).toBe('format');
			let resolve!: (ok: boolean) => void;
			host.approve.mockImplementationOnce(() => new Promise<boolean>(done => {
				resolve = done;
			}));
			const first = host.invoke('compose', 3, media);
			await vi.waitFor(() => expect(resolve).toBeDefined());
			expect((await host.invoke('compose', 4, media)).error).toBe('upload');
			host.account.mockReturnValue({ ...current, id: 'user-2' });
			resolve(true);
			await first;
			expect(host.upload).not.toHaveBeenCalled();
			expect(host.compose).not.toHaveBeenCalled();
		} finally {
			host.shutdown();
		}
	});
	test('bounds connection attempts and cleans up on navigation', () => {
		vi.useFakeTimers();
		const host = mount();
		vi.advanceTimersByTime(20000);
		expect(host.unavailable).toHaveBeenCalledOnce();
		host.shutdown();
		const next = mount();
		next.connect();
		vi.advanceTimersByTime(20000);
		expect(next.unavailable).not.toHaveBeenCalled();
		next.shutdown();
		vi.advanceTimersByTime(60000);
		expect(next.port.close).toHaveBeenCalledOnce();
		expect(next.expire).not.toHaveBeenCalled();
	});
});
