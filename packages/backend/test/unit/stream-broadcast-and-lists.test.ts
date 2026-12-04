/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, test, vi } from 'vitest';
import Connection, { MAX_SEND_BUFFER_BYTES } from '@/server/api/stream/Connection.js';
import Channel from '@/server/api/stream/channel.js';
import { LocalTimelineChannel } from '@/server/api/stream/channels/local-timeline.js';
import { UserListChannel } from '@/server/api/stream/channels/user-list.js';
import type { Packed } from '@/misc/json-schema.js';

class TestChannel extends Channel {
	public readonly chName = 'test';
	public init() {}

	public isMutedOrBlocked(note: Packed<'Note'>) {
		return this.isNoteMutedOrBlocked(note);
	}
}

const connections: Connection[] = [];
const channels: { dispose(): void }[] = [];

afterEach(() => {
	for (const channel of channels.splice(0)) channel.dispose();
	for (const connection of connections.splice(0)) connection.dispose();
	vi.useRealTimers();
});

async function setupConnection(userId = 'owner', subscriber = new EventEmitter()) {
	const userProfileCache = { fetch: vi.fn(async () => ({ mutedInstances: [] as string[] })) };
	const emptyCache = { fetch: vi.fn(async () => new Set<string>()) };
	const connection = new Connection(
		{} as never,
		{} as never,
		{
			userProfileCache,
			userFollowingsCache: { fetch: async () => ({}) },
			userMutingsCache: emptyCache,
			userBlockedCache: emptyCache,
			renoteMutingsCache: emptyCache,
		} as never,
		{} as never,
		{ userFollowingChannelsCache: emptyCache } as never,
		{ mutingChannelsCache: emptyCache } as never,
		{} as never,
		{ user: { id: userId } as never, token: null },
	);
	connections.push(connection);
	const ws = Object.assign(new EventEmitter(), {
		readyState: WebSocket.OPEN as number,
		bufferedAmount: 0,
		send: vi.fn(),
		terminate: vi.fn(),
	});
	await connection.listen(subscriber, ws as never);
	return { connection, subscriber, userProfileCache, ws };
}

function setupList(
	connection: Connection,
	id: string,
	exists: ReturnType<typeof vi.fn>,
	find: ReturnType<typeof vi.fn>,
	filter = vi.fn(async (note: Packed<'Note'>) => note),
) {
	const list = new UserListChannel(
		{ exists } as never,
		{ find } as never,
		{ id, connection },
		{} as never,
		{ isLanguageVisibleToMe: async () => true } as never,
		{ filter } as never,
	);
	channels.push(list);
	return list;
}

describe('stream encoding', () => {
	test.each([undefined, null, false, 0, '', { omitted: undefined, array: [null, '絵😀'] }])(
		'preserves the exact channel frame for %j',
		async body => {
			const { connection, ws } = await setupConnection();
			const id = 'tab:"\\\n雪😀';
			const type = 'type:"\\\n雪😀';
			const channel = new TestChannel({ id, connection });
			channel.send({ type, body } as never);
			expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'channel', body: { id, type, body } }));
		},
	);

	test('encodes a shared channel body once with the correct toJSON key and each subscription ID', async () => {
		const first = await setupConnection();
		const second = await setupConnection();
		const toJSON = vi.fn((key: string) => ({ key, text: '日本語'.repeat(1024) }));
		const body = { toJSON };
		const event = { type: 'update', body };
		const byteLength = vi.spyOn(Buffer, 'byteLength');
		new TestChannel({ id: 'first', connection: first.connection }).send(event as never);
		new TestChannel({ id: 'second', connection: second.connection }).send(event as never);

		expect(toJSON).toHaveBeenCalledExactlyOnceWith('body');
		expect(byteLength.mock.calls.filter(([value]) => typeof value === 'string' && value.startsWith(',"body":'))).toHaveLength(1);
		for (const [id, ws] of [['first', first.ws], ['second', second.ws]] as const) {
			expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
				type: 'channel', body: { id, type: 'update', body: { key: 'body', text: '日本語'.repeat(1024) } },
			}));
		}
	});

	test('shares the original local timeline note across viewers and serializes personalized copies independently', async () => {
		vi.useFakeTimers();
		const subscriber = new EventEmitter();
		const personalized = await setupConnection('personalized', subscriber);
		const first = await setupConnection('first', subscriber);
		const second = await setupConnection('second', subscriber);
		const filter = async (note: Packed<'Note'>, viewerId: string) =>
			viewerId === 'personalized' ? { ...note, text: 'viewer-specific' } : note;

		for (const [id, { connection }] of [['private', personalized], ['local-1', first], ['local-2', second]] as const) {
			const channel = new LocalTimelineChannel(
				{ id, connection },
				{} as never,
				{ getUserPolicies: async () => ({ ltlAvailable: true }) } as never,
				{ isLanguageVisibleToMe: async () => true } as never,
				{ filter } as never,
			);
			channels.push(channel);
			await channel.init({});
		}

		const note = {
			id: 'note',
			userId: 'author',
			user: Object.freeze({ id: 'author', host: null }),
			visibility: 'public',
			text: 'shared text',
		};
		const toJSON = vi.fn(() => note);
		const source = Object.freeze(Object.defineProperty({ ...note }, 'toJSON', { value: toJSON }));
		const sendShared = vi.spyOn(personalized.connection, 'sendSharedChannelMessage');
		subscriber.emit('notesStream', source);
		await vi.advanceTimersByTimeAsync(0);

		expect(toJSON).toHaveBeenCalledExactlyOnceWith('body');
		expect(sendShared).not.toHaveBeenCalled();
		expect(personalized.ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
			type: 'channel', body: { id: 'private', type: 'note', body: { ...note, text: 'viewer-specific' } },
		}));
		for (const [id, { ws }] of [['local-1', first], ['local-2', second]] as const) {
			expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
				type: 'channel', body: { id, type: 'note', body: note },
			}));
		}
	});

	test('preserves omission when toJSON returns undefined', async () => {
		const { connection, ws } = await setupConnection();
		const channel = new TestChannel({ id: 'tab', connection });
		const body = { toJSON: (key: string) => key === 'body' ? undefined : null };
		channel.send({ type: 'test', body } as never);
		expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'channel', body: { id: 'tab', type: 'test', body } }));
	});

	test('keeps two-argument channel sends independent of shared encodings', async () => {
		const { connection, ws } = await setupConnection();
		const channel = new TestChannel({ id: 'viewer', connection });
		const body = { text: 'before' };
		channel.send({ type: 'update', body });
		body.text = 'after';
		channel.send('update', body);
		expect(ws.send.mock.calls.map(([message]) => JSON.parse(message).body.body.text)).toEqual(['before', 'after']);
	});

	test('pre-encodes broadcast once and checks each socket independently', async () => {
		const subscriber = new EventEmitter();
		const closed = await setupConnection('closed', subscriber);
		const blocked = await setupConnection('blocked', subscriber);
		const first = await setupConnection('first', subscriber);
		const second = await setupConnection('second', subscriber);
		closed.ws.readyState = WebSocket.CLOSED;
		blocked.ws.bufferedAmount = MAX_SEND_BUFFER_BYTES;
		const toJSON = vi.fn(() => ({ text: '放送' }));
		subscriber.emit('broadcast', { type: 'test', body: { toJSON } });

		expect(toJSON).toHaveBeenCalledExactlyOnceWith('body');
		expect(closed.ws.send).not.toHaveBeenCalled();
		expect(closed.ws.terminate).not.toHaveBeenCalled();
		expect(blocked.ws.terminate).toHaveBeenCalledOnce();
		expect(blocked.ws.send).not.toHaveBeenCalled();
		const expected = JSON.stringify({ type: 'test', body: { text: '放送' } });
		expect(first.ws.send).toHaveBeenCalledExactlyOnceWith(expected);
		expect(second.ws.send).toHaveBeenCalledExactlyOnceWith(expected);
	});

	test('uses UTF-8 bytes for the complete frame, including each subscription ID', async () => {
		const allowed = await setupConnection();
		const oversized = await setupConnection();
		const id = '雪😀';
		const event = { type: '型', body: { text: '投稿' } };
		const expected = JSON.stringify({ type: 'channel', body: { id, ...event } });
		allowed.ws.bufferedAmount = oversized.ws.bufferedAmount = MAX_SEND_BUFFER_BYTES - Buffer.byteLength(expected);
		new TestChannel({ id, connection: allowed.connection }).send(event);
		new TestChannel({ id: id + '雪', connection: oversized.connection }).send(event);
		expect(allowed.ws.send).toHaveBeenCalledExactlyOnceWith(expected);
		expect(allowed.ws.terminate).not.toHaveBeenCalled();
		expect(oversized.ws.send).not.toHaveBeenCalled();
		expect(oversized.ws.terminate).toHaveBeenCalledOnce();
	});
});

test('instance mute checks use the connection set and pick up refreshed profiles', async () => {
	const { connection, userProfileCache } = await setupConnection();
	const channel = new TestChannel({ id: 'test', connection });
	const note = { userId: 'remote', user: { id: 'remote', host: 'example.com' } } as Packed<'Note'>;
	userProfileCache.fetch.mockResolvedValueOnce({ mutedInstances: ['example.com'] });
	await connection.fetch();
	const has = vi.spyOn(connection.userMutedInstances, 'has');

	expect(channel.isMutedOrBlocked(note)).toBe(true);
	expect(channel.isMutedOrBlocked(note)).toBe(true);
	expect(has).toHaveBeenCalledTimes(2);
	expect(has).toHaveBeenLastCalledWith('example.com');

	await connection.fetch();
	expect(channel.isMutedOrBlocked(note)).toBe(false);
});

describe('shared user list memberships', () => {
	test('checks ownership per subscriber and shares initial and periodic fetches until the last release', async () => {
		vi.useFakeTimers();
		const first = await setupConnection();
		const second = await setupConnection();
		const stranger = await setupConnection('stranger');
		const other = await setupConnection();
		const initial = Promise.withResolvers<{ userId: string, withReplies: boolean }[]>();
		const exists = vi.fn(async (options: { where: { userId: string } }) => options.where.userId === 'owner');
		const find = vi.fn().mockReturnValueOnce(initial.promise).mockResolvedValue([]);
		const a = setupList(first.connection, 'a', exists, find);
		const b = setupList(second.connection, 'b', exists, find);
		const denied = setupList(stranger.connection, 'denied', exists, find);
		const separate = setupList(other.connection, 'other', exists, find);

		await expect(Promise.all([
			a.init({ listId: 'shared' }),
			b.init({ listId: 'shared' }),
			denied.init({ listId: 'shared' }),
		])).resolves.toEqual([true, true, false]);
		expect(exists.mock.calls.map(([options]) => options.where)).toEqual([
			{ id: 'shared', userId: 'owner' },
			{ id: 'shared', userId: 'owner' },
			{ id: 'shared', userId: 'stranger' },
		]);
		expect(stranger.subscriber.listenerCount('notesStream')).toBe(0);
		expect(stranger.subscriber.listenerCount('userListStream:shared')).toBe(0);
		expect(find).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(1);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(find).toHaveBeenCalledOnce();
		initial.resolve([]);
		await vi.advanceTimersByTimeAsync(0);
		await separate.init({ listId: 'separate' });
		expect(find).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(2);
		a.dispose();
		a.dispose();
		expect(first.subscriber.listenerCount('notesStream')).toBe(0);
		expect(second.subscriber.listenerCount('notesStream')).toBe(1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(find.mock.calls.slice(2).map(([options]) => options.where.userListId)).toEqual(['shared', 'separate']);

		b.dispose();
		separate.dispose();
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(find).toHaveBeenCalledTimes(4);
	});

	test('shares the refreshed membership with each viewer’s own visibility and output settings', async () => {
		vi.useFakeTimers();
		const first = await setupConnection();
		const second = await setupConnection();
		const third = await setupConnection();
		const fourth = await setupConnection();
		const exists = vi.fn().mockResolvedValue(true);
		const find = vi.fn().mockResolvedValue([{ userId: 'member', withReplies: true }]);
		const viewerFilter = vi.fn(async (note: Packed<'Note'>) => ({ ...note, text: 'viewer-specific' }));
		const a = setupList(first.connection, 'a', exists, find);
		const b = setupList(second.connection, 'b', exists, find, viewerFilter);
		const c = setupList(third.connection, 'c', exists, find);
		const d = setupList(fourth.connection, 'd', exists, find);
		await Promise.all([
			a.init({ listId: 'notes' }),
			b.init({ listId: 'notes' }),
			c.init({ listId: 'notes', withFiles: true }),
			d.init({ listId: 'notes' }),
		]);
		await vi.advanceTimersByTimeAsync(0);
		const note = {
			userId: 'member',
			user: { id: 'member', host: null },
			visibility: 'public',
			text: 'shared',
		};
		const emit = async (source: object) => {
			for (const { subscriber } of [first, second, third, fourth]) subscriber.emit('notesStream', source);
			await vi.advanceTimersByTimeAsync(0);
		};

		await emit({ ...note, visibility: 'specified', visibleUserIds: ['someone-else'] });
		expect(viewerFilter).not.toHaveBeenCalled();
		expect(first.ws.send).not.toHaveBeenCalled();

		const byteLength = vi.spyOn(Buffer, 'byteLength');
		await emit(note);
		expect(byteLength.mock.calls.filter(([value]) => typeof value === 'string' && value.startsWith(',"body":'))).toHaveLength(1);
		expect(fourth.ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'channel', body: { id: 'd', type: 'note', body: note } }));
		expect(first.ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'channel', body: { id: 'a', type: 'note', body: note } }));
		expect(second.ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
			type: 'channel', body: { id: 'b', type: 'note', body: { ...note, text: 'viewer-specific' } },
		}));
		expect(third.ws.send).not.toHaveBeenCalled();

		find.mockResolvedValue([]);
		await vi.advanceTimersByTimeAsync(5_000);
		await emit(note);
		expect(first.ws.send).toHaveBeenCalledOnce();
		expect(second.ws.send).toHaveBeenCalledOnce();
	});

	test('starts a fresh tracker on reconnect and ignores the previous tracker’s late result', async () => {
		vi.useFakeTimers();
		const viewer = await setupConnection();
		const old = Promise.withResolvers<{ userId: string, withReplies: boolean }[]>();
		const exists = vi.fn().mockResolvedValue(true);
		const find = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue([{ userId: 'current', withReplies: false }]);
		const first = setupList(viewer.connection, 'first', exists, find);
		await first.init({ listId: 'reconnect' });
		first.dispose();
		expect(vi.getTimerCount()).toBe(0);

		const second = setupList(viewer.connection, 'second', exists, find);
		await second.init({ listId: 'reconnect' });
		expect(find).toHaveBeenCalledTimes(2);
		old.resolve([{ userId: 'retired', withReplies: true }]);
		for (const userId of ['retired', 'current']) {
			viewer.subscriber.emit('notesStream', { userId, user: { id: userId, host: null }, visibility: 'public' });
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(viewer.ws.send).toHaveBeenCalledOnce();
		expect(JSON.parse(viewer.ws.send.mock.calls[0][0]).body.body.userId).toBe('current');
	});
});
