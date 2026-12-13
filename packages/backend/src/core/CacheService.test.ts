/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CacheService } from '@/core/CacheService.js';
import type { MiLocalUser } from '@/models/User.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import type { UsersRepository } from '@/models/_.js';
import type { Redis } from 'ioredis';

describe('CacheService Pub/Sub invalidation', () => {
	const user = { id: 'user', token: 'old-token' } as MiLocalUser & { token: string };
	const otherUser = { id: 'other-user', token: 'other-token' } as MiLocalUser & { token: string };
	const usersRepository = {
		findOneBy: vi.fn(async () => user),
		findOneByOrFail: vi.fn(async () => user),
	};
	let subscriber: EventEmitter;
	let cache: CacheService;

	function publish(message: GlobalEvents['internal']['payload']) {
		subscriber.emit('message', 'test', JSON.stringify({ channel: 'internal', message }));
	}

	beforeEach(() => {
		vi.clearAllMocks();
		subscriber = new EventEmitter();
		cache = new CacheService(
			{} as Redis, subscriber as Redis, usersRepository as unknown as UsersRepository,
			{} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
		);

		cache.userByIdCache.set(user.id, user);
		cache.localUserByIdCache.set(user.id, user);
		cache.localUserByNativeTokenCache.set(user.token, user);
		cache.localUserByNativeTokenCache.set(otherUser.token, otherUser);
		cache.localUserByNativeTokenCache.set('another-cached-token', user);
		cache.localUserByNativeTokenCache.set('unknown-token', null);
	});

	afterEach(() => {
		cache.dispose();
	});

	test.each([
		{ type: 'remoteUserUpdated', body: { id: user.id } },
		{ type: 'localUserUpdated', body: { id: user.id } },
		{ type: 'userChangeSuspendedState', body: { id: user.id, isSuspended: true } },
		{ type: 'userChangeDeletedState', body: { id: user.id, isDeleted: true } },
	] as const)('$type evicts matching users from all four caches without querying the database', message => {
		cache.uriPersonCache.set('https://example.test/user', user);
		cache.uriPersonCache.set('https://example.test/other', otherUser);
		cache.uriPersonCache.set('https://example.test/user-alias', user);
		cache.uriPersonCache.set('https://example.test/missing', null);

		publish(message);

		expect(cache.userByIdCache.get(user.id)).toBeUndefined();
		expect(cache.localUserByIdCache.get(user.id)).toBeUndefined();
		expect(cache.uriPersonCache.get('https://example.test/user')).toBeUndefined();
		expect(cache.uriPersonCache.get('https://example.test/user-alias')).toBeUndefined();
		expect(cache.localUserByNativeTokenCache.get(user.token)).toBeUndefined();
		expect(cache.localUserByNativeTokenCache.get('another-cached-token')).toBeUndefined();
		expect(cache.uriPersonCache.get('https://example.test/other')).toBe(otherUser);
		expect(cache.uriPersonCache.get('https://example.test/missing')).toBeNull();
		expect(cache.localUserByNativeTokenCache.get(otherUser.token)).toBe(otherUser);
		expect(cache.localUserByNativeTokenCache.get('unknown-token')).toBeNull();
		expect(usersRepository.findOneBy).not.toHaveBeenCalled();
		expect(usersRepository.findOneByOrFail).not.toHaveBeenCalled();
	});

	test('token regeneration evicts the old token and matching user entries without querying the database', () => {
		cache.localUserByNativeTokenCache.set(user.token, null);

		publish({ type: 'userTokenRegenerated', body: { id: user.id, oldToken: user.token, newToken: 'new-token' } });

		expect(cache.userByIdCache.get(user.id)).toBeUndefined();
		expect(cache.localUserByIdCache.get(user.id)).toBeUndefined();
		expect(cache.localUserByNativeTokenCache.get(user.token)).toBeUndefined();
		expect(cache.localUserByNativeTokenCache.get('another-cached-token')).toBeUndefined();
		expect(cache.localUserByNativeTokenCache.get('new-token')).toBeUndefined();
		expect(cache.localUserByNativeTokenCache.get(otherUser.token)).toBe(otherUser);
		expect(cache.localUserByNativeTokenCache.get('unknown-token')).toBeNull();
		expect(usersRepository.findOneBy).not.toHaveBeenCalled();
		expect(usersRepository.findOneByOrFail).not.toHaveBeenCalled();
	});
});
