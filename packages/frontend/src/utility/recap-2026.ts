/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type RecapMedia = {
	blob: Blob;
	text: string;
	alt: string;
};

type Account = { id: string; username: string; token: string };
type Context = { origin: string; subject: string; closesAt: number; serverTime: number };

// Drive can return either a legacy ?url= proxy or a typed /avatar/<encoded>
// path. Only unwrap our own proxies, once. Keep the media's query intact.
export function recapAvatarUrls(avatar: string, mediaProxy: string): string[] {
	const origin = window.location.origin;
	const input = new URL(avatar, origin);
	const prefix = [origin + '/proxy/', new URL(mediaProxy, origin).href.replace(/\/$/, '') + '/']
		.find(p => input.href.startsWith(p));
	let source = input.href;
	if (prefix) {
		const path = input.href.slice(prefix.length).split(/[?#]/, 1)[0];
		source = input.searchParams.get('url') || decodeURIComponent(path.replace(/^(?:avatar|image|static)\//, ''));
	}
	if (!source) return [];
	const url = new URL('/proxy/image/' + encodeURIComponent(source.replace(/^https:\/\//i, '')), origin);
	url.searchParams.set('avatar', '1');
	url.searchParams.set('origin', '1');
	// Prefer a single still frame. Retry the original avatar conversion on
	// a different cache key if the static variant is unavailable.
	return [url.href + '&static=1', url.href];
}

export async function recapPortrait(avatar: string, mediaProxy: string): Promise<string | null> {
	let urls: string[];
	try {
		urls = recapAvatarUrls(avatar, mediaProxy);
	} catch {
		return null;
	}
	for (const url of urls) {
		const img = new Image();
		img.crossOrigin = 'anonymous';
		img.referrerPolicy = 'no-referrer';
		let timer: number | undefined;
		try {
			img.src = url;
			// Both attempts must finish within the frame's ten-second deadline.
			await Promise.race([img.decode(), new Promise<never>((_, reject) => {
				timer = window.setTimeout(() => reject(new Error('timeout')), 4000);
			})]);
			const side = Math.min(img.naturalWidth, img.naturalHeight);
			if (!side) continue;
			const canvas = window.document.createElement('canvas');
			canvas.width = canvas.height = 384;
			const g = canvas.getContext('2d');
			if (!g) return null;
			g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 384, 384);
			const icon = canvas.toDataURL('image/png');
			if (icon.startsWith('data:image/png;base64,')) return icon;
		} catch {
			// Missing or undecodable media should not block the rest of the recap.
		} finally {
			window.clearTimeout(timer);
			img.removeAttribute('src');
		}
	}
	return null;
}

type Host<FileType> = {
	frame: HTMLIFrameElement;
	account: () => Account | null;
	maxBytes: number;
	maxText: number;
	portrait: () => Promise<string | null>;
	approve: (media: RecapMedia) => Promise<boolean>;
	upload: (media: RecapMedia, name: string) => Promise<FileType | null>;
	compose: (file: FileType, text: string) => void;
	connected: () => void;
	unavailable: () => void;
	expire: () => void;
	login: (url: string) => Promise<boolean>;
};

export async function recapContext(token: string, transactionId: string, signal: AbortSignal): Promise<Context | null> {
	const response = await window.fetch('/api/recap/2026', {
		method: 'GET',
		signal,
		credentials: 'omit',
		cache: 'no-store',
		redirect: 'error',
		referrerPolicy: 'no-referrer',
		headers: { Authorization: 'Bearer ' + token, 'X-Client-Transaction-Id': transactionId },
	});
	if ([401, 403, 410].includes(response.status)) return null;
	if (!response.ok) throw new Error('unavailable');
	const ctx: Context = await response.json();
	const ttl = ctx.closesAt - ctx.serverTime;
	const url = new URL(ctx.origin);
	if (url.protocol !== 'https:' || url.origin !== ctx.origin || url.origin === window.location.origin ||
		!url.hostname.endsWith('.' + window.location.hostname) || url.port ||
		!Number.isSafeInteger(ctx.serverTime) || !Number.isSafeInteger(ctx.closesAt) || ttl <= 0 || ttl > 60 * 86400000 ||
		typeof ctx.subject !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(ctx.subject)) throw new Error('invalid context');
	return ctx;
}

// Only allow the two media formats produced by the recap player.
export async function mediaName(media: RecapMedia, maxBytes: number, maxText: number): Promise<string | null> {
	const { blob, text, alt } = media;
	if (!(blob instanceof Blob) || blob.size < 32 || !Number.isSafeInteger(maxBytes) || blob.size > maxBytes ||
		typeof text !== 'string' || !Number.isSafeInteger(maxText) || text.length > maxText ||
		typeof alt !== 'string' || alt.length > 512) return null;
	const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
	if (blob.type === 'image/png' && [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((v, i) => v === head[i])) {
		const view = new DataView(head.buffer);
		const width = view.getUint32(16);
		const height = view.getUint32(20);
		if (width > 0 && height > 0 && width <= 2160 && height <= 2160) return 'year-2026.png';
	}
	if (blob.type === 'video/mp4' && String.fromCharCode(...head.slice(4, 8)) === 'ftyp') return 'year-2026.mp4';
	return null;
}

export function attachRecap<T extends { id: string; userId?: string | null }>(context: Context, host: Host<T>): () => void {
	const initial = host.account();
	if (!initial) throw new Error('account');
	const id = initial.id;
	const token = initial.token;
	const deadline = Date.now() + context.closesAt - context.serverTime;
	let active = true;
	let busy = false;
	let port: MessagePort | null = null;

	function check() {
		const current = host.account();
		if (!active || Date.now() >= deadline || !current || current.id !== id || current.token !== token) throw new Error('account');
		return current;
	}

	async function handle(payload: { action: string } & RecapMedia) {
		const current = check();
		if (payload.action === 'owner') return { subject: context.subject };
		if (payload.action === 'profile') {
			const icon = await host.portrait();
			check();
			return { handle: '@' + current.username, icon };
		}
		if (busy) throw new Error('busy');
		if (payload.action === 'login') {
			return await host.login(context.origin + '/auth/login');
		}
		if (payload.action !== 'compose') throw new Error('unknown');
		busy = true;
		try {
			const media = { blob: payload.blob, text: payload.text, alt: payload.alt };
			const name = await mediaName(media, host.maxBytes, host.maxText);
			check();
			if (!name) throw new Error(media.blob?.size > host.maxBytes ? 'size' : 'format');
			if (!await host.approve(media)) return false;
			check();
			const file = await host.upload(media, name);
			check();
			if (!file) return false;
			if (!file.id || (file.userId != null && file.userId !== id)) throw new Error('file');
			host.compose(file, media.text);
			return true;
		} finally {
			busy = false;
		}
	}

	function connect(event: MessageEvent) {
		if (!active || port || event.origin !== context.origin || event.source !== host.frame.contentWindow ||
			event.data !== 'recap-2026' || event.ports.length !== 1) return;
		const channel = event.ports[0];
		port = channel;
		window.clearTimeout(handshake);
		host.connected();
		channel.onmessage = async ({ data }) => {
			const n = data?.n;
			if (!Number.isSafeInteger(n) || n < 1) return;
			try {
				const value = await handle(data);
				if (active) channel.postMessage({ n, value });
			} catch (error) {
				// No native token, exception details, local ID or Drive file crosses the boundary.
				const code = error instanceof Error && ['size', 'format'].includes(error.message) ? error.message : 'upload';
				if (active) channel.postMessage({ n, error: data.action === 'compose' ? code : 'account' });
			}
		};
	}

	window.addEventListener('message', connect);
	const handshake = window.setTimeout(() => {
		if (active && !port) host.unavailable();
	}, 20000);
	// Long campaigns exceed the signed 32-bit delay supported by browsers.
	let timeout: number;

	function scheduleExpiry() {
		const remaining = deadline - Date.now();
		timeout = window.setTimeout(() => {
			if (!active) return;
			if (Date.now() < deadline) scheduleExpiry();
			else host.expire();
		}, Math.min(remaining, 86400000));
	}

	scheduleExpiry();
	host.frame.src = context.origin + '/recap/';
	return () => {
		active = false;
		window.clearTimeout(timeout);
		window.clearTimeout(handshake);
		window.removeEventListener('message', connect);
		port?.close();
		host.frame.removeAttribute('src');
	};
}
