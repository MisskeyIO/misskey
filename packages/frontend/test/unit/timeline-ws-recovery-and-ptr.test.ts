/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h, ref } from 'vue';
import type { RenderResult } from '@testing-library/vue';
import type { IPaginator, MisskeyEntity } from '@/utility/paginator.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { Paginator } from '@/utility/paginator.js';
import { useStream } from '@/stream.js';
import MkStreamingNotesTimeline from '@/components/MkStreamingNotesTimeline.vue';
import MkPullToRefresh from '@/components/MkPullToRefresh.vue';

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn(), misskeyApiGet: vi.fn() }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn(), playMisskeySfxFile: vi.fn() }));
vi.mock('@/preferences.js', async () => {
	const { ref } = await import('vue');
	return {
		prefer: {
			s: { animation: false, enablePullToRefresh: false, enableInfiniteScroll: false },
			r: { dimension: ref(0) },
		},
	};
});
vi.mock('@/components/MkNote.vue', async () => {
	const { defineComponent, h } = await import('vue');
	return {
		default: defineComponent({
			props: { note: { type: Object, required: true } },
			setup: (props) => () => h('article', { 'data-note-id': props.note.id }),
		}),
	};
});

// #region fake server

/** A WebSocket whose server side the test controls. A half-open socket is one with answersPing = false. */
class FakeWebSocket extends EventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static readonly instances: FakeWebSocket[] = [];

	readonly CONNECTING = 0;
	readonly OPEN = 1;
	readonly CLOSING = 2;
	readonly CLOSED = 3;

	readyState = FakeWebSocket.CONNECTING;
	binaryType: BinaryType = 'blob';
	answersPing = true;
	readonly sent: string[] = [];

	constructor(readonly url: string) {
		super();
		FakeWebSocket.instances.push(this);
		queueMicrotask(() => {
			if (this.readyState !== FakeWebSocket.CONNECTING) return;
			this.readyState = FakeWebSocket.OPEN;
			this.dispatchEvent(new Event('open'));
		});
	}

	send(data: string) {
		this.sent.push(data);
		if (data === 'ping' && this.answersPing) {
			queueMicrotask(() => this.receive({ type: 'pong' }));
		}
	}

	close() {
		this.readyState = FakeWebSocket.CLOSED;
	}

	receive(payload: unknown) {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
	}

	/** The server terminates the connection and the client notices. */
	dropFromServer() {
		this.readyState = FakeWebSocket.CLOSED;
		this.dispatchEvent(new Event('close'));
	}

	channelId(channel: string): string {
		for (const frame of this.sent.toReversed()) {
			if (!frame.startsWith('{')) continue;
			const { type, body } = JSON.parse(frame) as { type: string; body?: { channel?: string; id?: string } };
			if (type === 'connect' && body?.channel === channel && body.id != null) return body.id;
		}
		throw new Error(`no connect frame for ${channel}`);
	}

	pings(): number {
		return this.sent.filter(x => x === 'ping').length;
	}
}

type FakeNote = MisskeyEntity & { userId: string; visibility: 'public'; text: string };

function note(n: number): FakeNote {
	return {
		id: String(n).padStart(4, '0'),
		createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
		userId: 'author',
		visibility: 'public',
		text: `note ${n}`,
	};
}

/** Notes stored on the fake server, answered with the same paging rules as the real timeline endpoints. */
const timeline: FakeNote[] = [];
const api = vi.mocked(misskeyApi);

function serveTimeline(params: { sinceId?: string; untilId?: string; limit?: number }): FakeNote[] {
	const limit = params.limit ?? 10;
	const newestFirst = timeline.toSorted((a, b) => a.id < b.id ? 1 : -1);
	if (params.sinceId != null && params.untilId == null) {
		const sinceId = params.sinceId;
		// sinceId only: oldest first, like FanoutTimelineEndpointService
		return newestFirst.filter(x => x.id > sinceId).reverse().slice(0, limit);
	}
	const untilId = params.untilId;
	return newestFirst.filter(x => untilId == null || x.id < untilId).slice(0, limit);
}

function timelineCalls() {
	return api.mock.calls.filter(([endpoint]) => endpoint === 'notes/timeline').map(([, params]) => params as { sinceId?: string });
}

/** Holds back the next sinceId request. The response reflects the server at the time of the request. */
function holdNextCatchUp() {
	let release!: () => void;
	const released = new Promise<void>(resolve => { release = resolve; });
	let held = false;
	api.mockImplementation(async (_endpoint, params) => {
		const query = params as { sinceId?: string; untilId?: string; limit?: number };
		const response = serveTimeline(query);
		if (query.sinceId != null && !held) {
			held = true;
			await released;
		}
		return response;
	});
	return () => release();
}

function failCatchUps() {
	api.mockImplementation(async (_endpoint, params) => {
		const query = params as { sinceId?: string; untilId?: string; limit?: number };
		if (query.sinceId != null) throw new Error('offline');
		return serveTimeline(query);
	});
}

function streamNote(n: number) {
	const socket = latestSocket();
	socket.receive({ type: 'channel', body: { id: socket.channelId('homeTimeline'), type: 'note', body: note(n) } });
}

// #endregion

// #region page state

let visibilityState: DocumentVisibilityState = 'visible';

function setVisibility(state: DocumentVisibilityState) {
	visibilityState = state;
	window.document.dispatchEvent(new Event('visibilitychange'));
}

async function settle(ms = 0) {
	await vi.advanceTimersByTimeAsync(ms);
}

function latestSocket(): FakeWebSocket {
	const socket = FakeWebSocket.instances.at(-1);
	if (socket == null) throw new Error('no socket');
	return socket;
}

function renderedIds(view: RenderResult): string[] {
	return Array.from(view.container.querySelectorAll('[data-note-id]')).map(x => x.getAttribute('data-note-id') ?? '');
}

async function renderHomeTimeline(scrollTop = 0) {
	const scroller = defineComponent({
		setup: () => () => h('div', { style: 'overflow-y: auto' }, [h(MkStreamingNotesTimeline, { src: 'home' })]),
	});
	const view = render(scroller, {
		global: { stubs: { MkLoading: true, MkError: true, MkResult: true, MkAd: true } },
	});
	const container = view.container.firstElementChild;
	if (!(container instanceof HTMLElement)) throw new Error('Expected the scroll container');
	let position = scrollTop;
	Object.defineProperty(container, 'scrollTop', {
		configurable: true,
		get: () => position,
		set: (value: number) => { position = value; },
	});
	await settle(10);
	return view;
}

const OriginalWebSocket = globalThis.WebSocket;

beforeAll(() => {
	vi.useFakeTimers();
	vi.stubGlobal('WebSocket', FakeWebSocket);
	Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => visibilityState });
	Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => visibilityState === 'hidden' });
});

beforeEach(async () => {
	timeline.splice(0, timeline.length, ...[1, 2, 3, 4, 5].map(note));
	api.mockReset();
	api.mockImplementation(async (endpoint, params) => {
		if (endpoint !== 'notes/timeline') throw new Error(`unexpected endpoint ${endpoint}`);
		return serveTimeline(params as { sinceId?: string; untilId?: string; limit?: number });
	});
	visibilityState = 'visible';
	useStream();
	await settle(10);
	latestSocket().answersPing = true;
});

afterEach(async () => {
	cleanup();
	// Let shared channel pools release their timers before the next test
	await settle(5000);
});

afterAll(() => {
	vi.useRealTimers();
	vi.stubGlobal('WebSocket', OriginalWebSocket);
});

// #endregion

describe('stream liveness probe', () => {
	test.each([
		{ name: 'the page becomes visible', trigger: () => setVisibility('visible') },
		{ name: 'the network comes back online', trigger: () => window.dispatchEvent(new Event('online')) },
		{ name: 'a frozen page resumes', trigger: () => window.document.dispatchEvent(new Event('resume')) },
	])('keeps a socket that answers the ping when $name', async ({ trigger }) => {
		const socket = latestSocket();
		const pingsBefore = socket.pings();

		trigger();
		await settle(10_000);

		expect(socket.pings()).toBe(pingsBefore + 1);
		expect(latestSocket()).toBe(socket);
		expect(useStream().state).toBe('connected');
	});

	test.each([
		{ name: 'the page becomes visible', trigger: () => setVisibility('visible') },
		{ name: 'the network comes back online', trigger: () => window.dispatchEvent(new Event('online')) },
		{ name: 'a frozen page resumes', trigger: () => window.document.dispatchEvent(new Event('resume')) },
	])('replaces a half-open socket that stays silent when $name', async ({ trigger }) => {
		const zombie = latestSocket();
		zombie.answersPing = false;

		trigger();
		await settle(4_000);
		expect(latestSocket()).toBe(zombie);

		await settle(1_100);
		expect(latestSocket()).not.toBe(zombie);
		expect(useStream().state).toBe('connected');
	});

	test('the periodic heartbeat also detects a half-open socket while the page stays visible', async () => {
		const zombie = latestSocket();
		zombie.answersPing = false;

		await settle(60_000 + 5_100);

		expect(zombie.pings()).toBeGreaterThan(0);
		expect(latestSocket()).not.toBe(zombie);
	});

	test('does not probe while the page is hidden', async () => {
		const socket = latestSocket();
		visibilityState = 'hidden';
		const pingsBefore = socket.pings();

		window.dispatchEvent(new Event('online'));
		await settle(61_000);

		expect(socket.pings()).toBe(pingsBefore);
	});
});

describe('home timeline catch-up', () => {
	test('the first connection does not fetch again', async () => {
		const view = await renderHomeTimeline();

		expect(renderedIds(view)).toEqual(['0005', '0004', '0003', '0002', '0001']);
		expect(timelineCalls()).toEqual([expect.not.objectContaining({ sinceId: expect.anything() })]);
	});

	test('fetches notes posted while a half-open socket was being replaced', async () => {
		const view = await renderHomeTimeline();
		latestSocket().answersPing = false;
		setVisibility('hidden');
		timeline.push(note(6), note(7));

		setVisibility('visible');
		await settle(5_100);

		expect(timelineCalls().at(-1)).toEqual(expect.objectContaining({ sinceId: '0005' }));
		expect(renderedIds(view)).toEqual(['0007', '0006', '0005', '0004', '0003', '0002', '0001']);
		// The new socket subscribes to the home timeline again
		expect(() => latestSocket().channelId('homeTimeline')).not.toThrow();
	});

	test('fetches notes posted while the server had dropped the socket', async () => {
		const view = await renderHomeTimeline();
		timeline.push(note(6));

		latestSocket().dropFromServer();
		await settle(100);

		expect(renderedIds(view)[0]).toBe('0006');
	});

	test('waits until the page is visible to catch up after a reconnect in the background', async () => {
		const view = await renderHomeTimeline();
		setVisibility('hidden');
		timeline.push(note(6));

		latestSocket().dropFromServer();
		await settle(100);
		expect(timelineCalls()).toHaveLength(1);

		setVisibility('visible');
		await settle(100);
		expect(renderedIds(view)[0]).toBe('0006');
	});

	test('catches up after a long time in the background even when the socket survived', async () => {
		const view = await renderHomeTimeline();
		setVisibility('hidden');
		timeline.push(note(6));
		await settle(30_000);

		setVisibility('visible');
		await settle(100);

		expect(timelineCalls().at(-1)).toEqual(expect.objectContaining({ sinceId: '0005' }));
		expect(renderedIds(view)[0]).toBe('0006');
	});

	test('a short switch away does not refetch', async () => {
		await renderHomeTimeline();
		setVisibility('hidden');
		await settle(5_000);

		setVisibility('visible');
		await settle(100);

		expect(timelineCalls()).toHaveLength(1);
	});

	test('reloads from the newest notes when more notes were missed than one page holds', async () => {
		const view = await renderHomeTimeline();
		for (let n = 6; n <= 45; n++) timeline.push(note(n));

		latestSocket().dropFromServer();
		await settle(100);

		expect(timelineCalls().at(-1)).toEqual(expect.not.objectContaining({ sinceId: expect.anything() }));
		expect(renderedIds(view)[0]).toBe('0045');
	});

	test('a pull-to-refresh also replaces a half-open socket', async () => {
		const timelineRef = ref<InstanceType<typeof MkStreamingNotesTimeline> | null>(null);
		render(defineComponent({
			setup: () => () => h(MkStreamingNotesTimeline, { src: 'home', ref: timelineRef }),
		}), { global: { stubs: { MkLoading: true, MkError: true, MkResult: true, MkAd: true } } });
		await settle(10);
		const zombie = latestSocket();
		zombie.answersPing = false;

		await timelineRef.value?.reloadTimeline();
		await settle(5_100);

		expect(latestSocket()).not.toBe(zombie);
	});
});

describe('catch-up racing with live notes', () => {
	const allUpTo8 = ['0008', '0007', '0006', '0005', '0004', '0003', '0002', '0001'];

	test.each([
		{ name: 'at the top', scrollTop: 0 },
		{ name: 'scrolled down', scrollTop: 5 },
	])('keeps id order when a live note arrives during the fetch ($name)', async ({ scrollTop }) => {
		const view = await renderHomeTimeline(scrollTop);
		const releaseCatchUp = holdNextCatchUp();
		timeline.push(note(6), note(7));
		latestSocket().dropFromServer();
		await settle(100);

		timeline.push(note(8));
		streamNote(8);
		await settle(10);
		releaseCatchUp();
		await settle(100);
		const scroller = view.container.firstElementChild!;
		scroller.scrollTop = 0;
		await fireEvent.scroll(scroller);

		expect(renderedIds(view)).toEqual(allUpTo8);
	});

	test('the second pass does not skip a note that was posted before a newer live note', async () => {
		const view = await renderHomeTimeline();
		const releaseCatchUp = holdNextCatchUp();
		timeline.push(note(6));
		latestSocket().dropFromServer();
		await settle(100);

		// 7 is missed by the first request and never arrives through the socket
		timeline.push(note(7), note(8));
		streamNote(8);
		await settle(10);
		latestSocket().dropFromServer();
		await settle(100);
		releaseCatchUp();
		await settle(100);

		expect(renderedIds(view)).toEqual(allUpTo8);
		expect(timelineCalls().at(-1)).toEqual(expect.objectContaining({ sinceId: '0006' }));
	});

	async function returnAfterBufferingNote6(view: RenderResult) {
		setVisibility('hidden');
		timeline.push(note(6));
		streamNote(6);
		await settle(30_000);
		expect(renderedIds(view)[0]).toBe('0005');
		setVisibility('visible');
	}

	test('retries a failed catch-up', async () => {
		const view = await renderHomeTimeline();
		api.mockRejectedValueOnce(new Error('offline'));

		await returnAfterBufferingNote6(view);
		timeline.push(note(7));
		await settle(2_000);

		expect(renderedIds(view).slice(0, 3)).toEqual(['0007', '0006', '0005']);
	});

	test('keeps the notes buffered while hidden when every catch-up attempt fails, and fills the gap later', async () => {
		const view = await renderHomeTimeline();
		failCatchUps();
		timeline.push(note(7));

		await returnAfterBufferingNote6(view);
		await settle(10_000);
		expect(renderedIds(view).slice(0, 2)).toEqual(['0006', '0005']);

		api.mockImplementation(async (_endpoint, params) => serveTimeline(params as { sinceId?: string; untilId?: string; limit?: number }));
		setVisibility('hidden');
		await settle(10);
		setVisibility('visible');
		await settle(100);

		expect(timelineCalls().at(-1)).toEqual(expect.objectContaining({ sinceId: '0005' }));
		expect(renderedIds(view).slice(0, 3)).toEqual(['0007', '0006', '0005']);
	});

	test('does not lose buffered notes while the timeline is reloading', async () => {
		const timelineRef = ref<InstanceType<typeof MkStreamingNotesTimeline> | null>(null);
		const view = render(defineComponent({
			setup: () => () => h(MkStreamingNotesTimeline, { src: 'home', ref: timelineRef }),
		}), { global: { stubs: { MkLoading: true, MkError: true, MkResult: true, MkAd: true } } });
		await settle(10);
		let finishReload!: () => void;
		const staleResponse = serveTimeline({ limit: 15 });
		api.mockImplementationOnce(() => new Promise(resolve => { finishReload = () => resolve(staleResponse); }));
		void timelineRef.value?.reloadTimeline();

		setVisibility('hidden');
		timeline.push(note(6));
		streamNote(6);
		await settle(30_000);
		setVisibility('visible');
		await settle(100);
		finishReload();
		await settle(100);

		expect(renderedIds(view)).toEqual(['0006', '0005', '0004', '0003', '0002', '0001']);
	});
});

describe('sub-pixel scroll position at the top', () => {
	test('a fractional scrollTop at the top still inserts new notes directly', async () => {
		const view = await renderHomeTimeline(0.5);

		streamNote(6);
		await settle(10);

		expect(renderedIds(view)[0]).toBe('0006');
	});

	test('a real scroll offset queues new notes instead', async () => {
		const view = await renderHomeTimeline(5);

		streamNote(6);
		await settle(10);

		expect(renderedIds(view)[0]).toBe('0005');
	});

	test.each([0, 0.333, 1])('pull-to-refresh starts at scrollTop %s', async (scrollTop) => {
		const refresher = vi.fn(async () => {});
		const { container } = render(MkPullToRefresh, { props: { refresher }, attrs: { style: 'overflow-y: auto' } });
		const root = container.firstElementChild;
		if (!(root instanceof HTMLElement)) throw new Error('Expected a pull-to-refresh root');
		Object.defineProperty(root, 'scrollTop', { configurable: true, get: () => scrollTop });

		await fireEvent.touchStart(root, { touches: [{ screenY: 100 }] });
		await fireEvent.touchMove(root, { touches: [{ screenY: 400 }] });
		await fireEvent.touchEnd(root);
		await settle(1_000);

		expect(refresher).toHaveBeenCalledTimes(1);
	});

	test('pull-to-refresh does not start when scrolled down', async () => {
		const refresher = vi.fn(async () => {});
		const { container } = render(MkPullToRefresh, { props: { refresher }, attrs: { style: 'overflow-y: auto' } });
		const root = container.firstElementChild;
		if (!(root instanceof HTMLElement)) throw new Error('Expected a pull-to-refresh root');
		Object.defineProperty(root, 'scrollTop', { configurable: true, get: () => 5 });

		await fireEvent.touchStart(root, { touches: [{ screenY: 100 }] });
		await fireEvent.touchMove(root, { touches: [{ screenY: 400 }] });
		await fireEvent.touchEnd(root);
		await settle(1_000);

		expect(refresher).not.toHaveBeenCalled();
	});
});

describe('Paginator.fetchNewer', () => {
	async function loadedPaginator() {
		const paginator: IPaginator = new Paginator('notes/timeline', {});
		await paginator.init();
		return paginator;
	}

	test('continues from the newest real note when a gap marker sorts after it', async () => {
		const paginator = await loadedPaginator();
		paginator.enqueue({ ...note(0), id: 'gap-marker-1', _shouldInsertGapMarker_: true });
		timeline.push(note(6));

		await paginator.fetchNewer();

		expect(timelineCalls().at(-1)).toEqual(expect.objectContaining({ sinceId: '0005' }));
	});

	test('does not start a second request while one is running', async () => {
		const paginator = await loadedPaginator();
		timeline.push(note(6));

		const first = paginator.fetchNewer();
		const second = paginator.fetchNewer();

		expect(await second).toEqual({ ok: false });
		expect(await first).toEqual({ ok: true, count: 1, newestId: '0006' });
		expect(timelineCalls()).toHaveLength(2);
		expect(paginator.items.value.map(x => x.id)).toEqual(['0006', '0005', '0004', '0003', '0002', '0001']);
	});

	test('does nothing without a note to continue from', async () => {
		timeline.splice(0);
		const paginator = await loadedPaginator();

		expect(await paginator.fetchNewer()).toEqual({ ok: false });
		expect(timelineCalls()).toHaveLength(1);
	});

	test('tells an empty result apart from a failed request', async () => {
		const paginator = await loadedPaginator();

		expect(await paginator.fetchNewer()).toEqual({ ok: true, count: 0, newestId: null });
		api.mockRejectedValueOnce(new Error('offline'));
		expect(await paginator.fetchNewer()).toEqual({ ok: false });
	});

	test('does not queue a note twice when the stream delivers it during the request', async () => {
		const paginator = await loadedPaginator();
		timeline.push(note(6), note(7));

		const fetching = paginator.fetchNewer({ toQueue: true });
		paginator.enqueue(note(6));
		await fetching;
		paginator.releaseQueue();

		expect(paginator.items.value.map(x => x.id)).toEqual(['0007', '0006', '0005', '0004', '0003', '0002', '0001']);
	});
});
