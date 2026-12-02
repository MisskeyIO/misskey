/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { AntennaService } from '@/core/AntennaService.js';
import type { MiAntenna } from '@/models/Antenna.js';
import type { MiNote } from '@/models/Note.js';

vi.mock('@/core/CacheService.js', () => ({ CacheService: class {} }));
vi.mock('@/core/FanoutTimelineService.js', () => ({ FanoutTimelineService: class {} }));
vi.mock('@/core/GlobalEventService.js', () => ({ GlobalEventService: class {} }));
vi.mock('@/core/RoleService.js', () => ({ RoleService: class {} }));
vi.mock('@/core/UtilityService.js', () => ({ UtilityService: class {} }));

const author = { id: 'author', username: 'Alice', host: null, isBot: false };

function antenna(overrides: Partial<MiAntenna> = {}): MiAntenna {
	return {
		id: 'antenna',
		userId: 'owner',
		name: 'Antenna',
		createdAt: new Date(0),
		lastUsedAt: new Date(0),
		isActive: true,
		src: 'all',
		user: null,
		userList: null,
		userListId: null,
		users: [],
		keywords: [],
		excludeKeywords: [],
		caseSensitive: false,
		excludeBots: false,
		withReplies: true,
		withFile: false,
		localOnly: false,
		excludeNotesInSensitiveChannel: false,
		expression: null,
		...overrides,
	};
}

function note(overrides: Partial<MiNote> = {}): MiNote {
	return {
		id: 'note',
		userId: author.id,
		visibility: 'public',
		text: 'Hello',
		cw: null,
		fileIds: [],
		...overrides,
	} as MiNote;
}

function setup(antennas: MiAntenna[] = []) {
	const redisForSub = new EventEmitter();
	const exec = vi.fn().mockResolvedValue([]);
	const pipeline = vi.fn(() => ({ exec }));
	const findBy = vi.fn().mockResolvedValue(antennas);
	const exists = vi.fn().mockResolvedValue(true);
	const fetch = vi.fn().mockResolvedValue({});
	const getFullApAccount = vi.fn((username: string, host: string | null) => `${username}@${host ?? 'local.example'}`);
	const publishAntennaStream = vi.fn();
	const push = vi.fn();
	const getUserPolicies = vi.fn().mockResolvedValue({ antennaNotesLimit: 20 });
	const dependencies = [
		{ pipeline },
		redisForSub,
		{ findBy },
		{ exists },
		{ userFollowingsCache: { fetch } },
		{ getFullApAccount },
		{ publishAntennaStream },
		{ push },
		{ getUserPolicies },
	] as unknown as ConstructorParameters<typeof AntennaService>;
	const service = new AntennaService(...dependencies);

	function publish(type: 'antennaCreated' | 'antennaUpdated' | 'antennaDeleted', body: MiAntenna) {
		redisForSub.emit('message', 'internal', JSON.stringify({ channel: 'internal', message: { type, body } }));
	}

	return { service, publish, findBy, getFullApAccount, exists, fetch, pipeline, exec, push, publishAntennaStream, getUserPolicies };
}

describe('checkHitAntenna', () => {
	test.each([
		{ text: 'Hello', cw: 'World', expected: true },
		{ text: 'Hello', cw: null, expected: false },
		{ text: 'hello world', cw: null, expected: false },
		{ text: 'Fallback', cw: null, expected: true },
		{ text: 'Hello World RED FLAG', cw: null, expected: true },
		{ text: 'Hello World red', cw: null, expected: true },
		{ text: 'Hello World red', cw: 'flag', expected: false },
		{ text: 'Fallback Block', cw: null, expected: false },
	])('matches case-sensitive groups in "$text" and "$cw"', async ({ text, cw, expected }) => {
		const { service } = setup();
		const target = antenna({
			caseSensitive: true,
			keywords: [[''], [], ['Hello', '', 'World'], ['Fallback']],
			excludeKeywords: [[''], ['red', 'flag'], ['Block']],
		});
		await expect(service.checkHitAntenna(target, note({ text, cw }), author)).resolves.toBe(expected);
	});

	test.each([
		{ text: 'HELLO', cw: 'world', expected: true },
		{ text: 'HELLO Blue', cw: 'world', expected: true },
		{ text: 'HELLO Blue', cw: 'world GREEN', expected: false },
		{ text: 'FALLBACK oops', cw: null, expected: false },
		{ text: null, cw: 'FALLBACK', expected: true },
		{ text: 'world', cw: null, expected: false },
	])('matches case-insensitive groups in "$text" and "$cw"', async ({ text, cw, expected }) => {
		const { service } = setup();
		const target = antenna({
			keywords: [['HeLLo', 'WoRLD'], ['Fallback']],
			excludeKeywords: [['bLUE', 'Green'], ['Oops']],
		});
		await expect(service.checkHitAntenna(target, note({ text, cw }), author)).resolves.toBe(expected);
	});

	test('cleans empty groups and preserves the rules for textless notes', async () => {
		const { service } = setup();
		const textless = note({ text: null, cw: null });
		await expect(service.checkHitAntenna(antenna({ keywords: [['']], excludeKeywords: [[], ['']] }), textless, author)).resolves.toBe(true);
		await expect(service.checkHitAntenna(antenna({ keywords: [['hello']] }), textless, author)).resolves.toBe(false);
		await expect(service.checkHitAntenna(antenna({ excludeKeywords: [['blocked']] }), textless, author)).resolves.toBe(false);
		await expect(service.checkHitAntenna(antenna({ excludeKeywords: [['blocked']] }), note({ text: '' }), author)).resolves.toBe(true);
	});

	test.each([
		{ username: 'Alice', host: null, listed: true },
		{ username: 'ALICE', host: 'LOCAL.EXAMPLE', listed: true },
		{ username: 'bob', host: 'REMOTE.EXAMPLE', listed: true },
		{ username: 'alice', host: 'remote.example', listed: false },
		{ username: 'bob', host: null, listed: false },
	])('matches mixed-case account lists for $username@$host', async ({ username, host, listed }) => {
		const { service } = setup();
		const users = ['@aLiCe', 'BoB@rEmOtE.ExAmPlE'];
		const noteUser = { ...author, username, host };
		await expect(service.checkHitAntenna(antenna({ src: 'users', users, caseSensitive: true }), note(), noteUser)).resolves.toBe(listed);
		await expect(service.checkHitAntenna(antenna({ src: 'users_blacklist', users }), note(), noteUser)).resolves.toBe(!listed);
	});

	test.each([
		{ label: 'remote author', settings: { localOnly: true }, post: {}, user: { host: 'remote.example' } },
		{ label: 'reply', settings: { withReplies: false }, post: { replyId: 'parent' }, user: {} },
		{ label: 'bot', settings: { excludeBots: true }, post: {}, user: { isBot: true } },
		{ label: 'missing attachment', settings: { withFile: true }, post: { fileIds: [] }, user: {} },
		{ label: 'sensitive channel', settings: { excludeNotesInSensitiveChannel: true }, post: { channel: { isSensitive: true } as MiNote['channel'] }, user: {} },
	])('rejects $label before either lookup', async ({ settings, post, user }) => {
		const { service, fetch, exists } = setup();
		const target = antenna({ src: 'list', userListId: 'list', ...settings });
		await expect(service.checkHitAntenna(target, note({ ...post, visibility: 'followers' }), { ...author, ...user })).resolves.toBe(false);
		expect(fetch).not.toHaveBeenCalled();
		expect(exists).not.toHaveBeenCalled();
	});

	test('accepts local, human, top-level notes with files outside sensitive channels', async () => {
		const { service } = setup();
		const target = antenna({ localOnly: true, withReplies: false, excludeBots: true, withFile: true, excludeNotesInSensitiveChannel: true });
		await expect(service.checkHitAntenna(target, note({ fileIds: ['file'] }), author)).resolves.toBe(true);
	});

	test.each([
		{ visibleUserIds: undefined, userId: 'author', expected: false },
		{ visibleUserIds: [], userId: 'author', expected: false },
		{ visibleUserIds: ['owner'], userId: 'author', expected: true },
		{ visibleUserIds: [], userId: 'owner', expected: true },
	])('checks specified visibility for $userId with recipients $visibleUserIds', async ({ visibleUserIds, userId, expected }) => {
		const { service, fetch, exists } = setup();
		const target = antenna({ src: 'list', userListId: 'list' });
		await expect(service.checkHitAntenna(target, note({ visibility: 'specified', visibleUserIds, userId }), author)).resolves.toBe(expected);
		expect(fetch).not.toHaveBeenCalled();
		expect(exists).toHaveBeenCalledTimes(expected ? 1 : 0);
	});

	test('checks follower visibility before list membership and accepts the antenna owner’s own note', async () => {
		const { service, fetch, exists } = setup();
		const target = antenna({ src: 'list', userListId: 'list' });
		const followersNote = note({ visibility: 'followers' });

		await expect(service.checkHitAntenna(target, followersNote, author)).resolves.toBe(false);
		expect(fetch).toHaveBeenCalledWith('owner');
		expect(exists).not.toHaveBeenCalled();

		await expect(service.checkHitAntenna(target, note({ visibility: 'followers', userId: 'owner' }), { ...author, id: 'owner' })).resolves.toBe(true);
		expect(exists).toHaveBeenLastCalledWith({ where: { userListId: 'list', userId: 'owner' } });

		fetch.mockResolvedValue({ [author.id]: { withReplies: false } });
		exists.mockResolvedValueOnce(false);
		await expect(service.checkHitAntenna(target, followersNote, author)).resolves.toBe(false);
		expect(exists).toHaveBeenLastCalledWith({ where: { userListId: 'list', userId: author.id } });
		await expect(service.checkHitAntenna(target, followersNote, author)).resolves.toBe(true);
	});
});

describe('addNoteToAntennas', () => {
	test('skips membership, followers, policies and Redis when synchronous filters reject every candidate', async () => {
		const { service, fetch, exists, getUserPolicies, pipeline, exec, publishAntennaStream } = setup([
			antenna({ id: 'keyword', src: 'list', userListId: 'list', keywords: [['missing']] }),
			antenna({ id: 'excluded', src: 'list', userListId: 'list', excludeKeywords: [['hello']] }),
			antenna({ id: 'no-list', src: 'list' }),
			antenna({ id: 'blacklist', src: 'users_blacklist', users: ['@ALICE'] }),
		]);
		await service.addNoteToAntennas(note({ visibility: 'followers' }), author);
		expect(fetch).not.toHaveBeenCalled();
		expect(exists).not.toHaveBeenCalled();
		expect(getUserPolicies).not.toHaveBeenCalled();
		expect(pipeline).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
		expect(publishAntennaStream).not.toHaveBeenCalled();
	});

	test('skips Redis when the remaining candidate fails an asynchronous check', async () => {
		const { service, exists, pipeline, exec } = setup([antenna({ src: 'list', userListId: 'list' })]);
		exists.mockResolvedValue(false);
		await service.addNoteToAntennas(note(), author);
		expect(exists).toHaveBeenCalledTimes(1);
		expect(pipeline).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	test('reuses loaded account settings and delivers synchronous and asynchronous matches in antenna order', async () => {
		const { service, findBy, getFullApAccount, exists, getUserPolicies, pipeline, exec, push, publishAntennaStream } = setup([
			antenna({ id: 'list', src: 'list', userListId: 'list' }),
			antenna({ id: 'users', src: 'users', users: ['@ALICE', 'BoB@remote.example'], keywords: [['HELLO']] }),
			antenna({ id: 'blacklist', src: 'users_blacklist', users: ['@BoB@remote.example'], keywords: [['hello']] }),
		]);
		await service.getAntennas();
		expect(findBy).toHaveBeenCalledWith({ isActive: true });
		expect(getFullApAccount).toHaveBeenCalledTimes(3);
		getFullApAccount.mockClear();

		const post = note();
		await service.addNoteToAntennas(post, author);
		expect(getFullApAccount.mock.calls).toEqual([[author.username, author.host]]);
		expect(exists).toHaveBeenCalledWith({ where: { userListId: 'list', userId: author.id } });
		expect(getUserPolicies).toHaveBeenCalledExactlyOnceWith('owner');
		expect(pipeline).toHaveBeenCalledTimes(1);
		expect(exec).toHaveBeenCalledTimes(1);
		for (const [index, id] of ['list', 'users', 'blacklist'].entries()) {
			expect(push).toHaveBeenNthCalledWith(index + 1, `antennaTimeline:${id}`, post.id, 20, pipeline.mock.results[0].value);
			expect(publishAntennaStream).toHaveBeenNthCalledWith(index + 1, id, 'note', post);
		}

		await service.addNoteToAntennas(post, author);
		expect(findBy).toHaveBeenCalledTimes(1);
		expect(getFullApAccount.mock.calls).toEqual([[author.username, author.host], [author.username, author.host]]);
	});

	test('replaces compiled keywords and account lists through PubSub creation, updates and deletion', async () => {
		const { service, publish, push } = setup();
		const add = async (text: string, host: string | null = null) => {
			push.mockClear();
			await service.addNoteToAntennas(note({ text }), { ...author, host });
			return push.mock.calls.map(([timeline]) => timeline);
		};

		await service.getAntennas();
		const created = antenna({ src: 'users', users: ['@ALICE'], keywords: [['HELLO']], excludeKeywords: [['BLOCK']] });
		publish('antennaCreated', created);
		expect(await add('hello')).toEqual(['antennaTimeline:antenna']);
		expect(await add('hello block')).toEqual([]);
		expect(await add('hello', 'remote.example')).toEqual([]);

		publish('antennaUpdated', {
			...created,
			users: ['@aLiCe@remote.example'],
			keywords: [['World']],
			excludeKeywords: [['Stop']],
			caseSensitive: true,
		});
		expect(await add('World', 'remote.example')).toEqual(['antennaTimeline:antenna']);
		expect(await add('World block', 'remote.example')).toEqual(['antennaTimeline:antenna']);
		expect(await add('World Stop', 'remote.example')).toEqual([]);
		expect(await add('world', 'remote.example')).toEqual([]);
		expect(await add('hello', 'remote.example')).toEqual([]);
		expect(await add('World')).toEqual([]);

		publish('antennaDeleted', created);
		expect(await add('World', 'remote.example')).toEqual([]);

		publish('antennaUpdated', created);
		expect(await add('hello')).toEqual(['antennaTimeline:antenna']);
	});
});
