/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createPrivateKey } from 'node:crypto';
import { beforeAll, describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { UserKeypairService } from '@/core/UserKeypairService.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';
import type { MiUserKeypair, UserKeypairsRepository } from '@/models/_.js';
import type { Redis } from 'ioredis';

describe('UserKeypairService', () => {
	const userId = 'user-id';
	const redisKey = `kvcache:userKeypair:${userId}`;
	let legacyKeypair: MiUserKeypair;
	let normalizedKeypair: MiUserKeypair;

	beforeAll(async () => {
		const { privateKey, publicKey } = await genRsaKeyPair();
		const pkcs1 = createPrivateKey(privateKey).export({ type: 'pkcs1', format: 'pem' }).toString();
		legacyKeypair = { userId, user: null, publicKey, privateKey: pkcs1 };
		normalizedKeypair = { ...legacyKeypair, privateKey: privateKey.trim() };
	});

	test('normalizes a DB key before caching in Redis and memory', async () => {
		const redis = mock<Redis>();
		const repository = mock<UserKeypairsRepository>();
		redis.get.mockResolvedValue(null);
		repository.findOneByOrFail.mockResolvedValue({ ...legacyKeypair });
		const service = new UserKeypairService(redis, repository);

		try {
			const result = await service.getUserKeypair(userId);
			expect(result).toEqual(normalizedKeypair);
			expect(repository.findOneByOrFail).toHaveBeenCalledWith({ userId });
			expect(redis.set).toHaveBeenCalledWith(redisKey, JSON.stringify(normalizedKeypair), 'EX', 86400);
			expect(await service.getUserKeypair(userId)).toBe(result);
			expect(redis.get).toHaveBeenCalledExactlyOnceWith(redisKey);
			expect(repository.findOneByOrFail).toHaveBeenCalledOnce();
		} finally {
			service.dispose();
		}
	});

	test('normalizes a legacy Redis entry when loading it into memory', async () => {
		const redis = mock<Redis>();
		const repository = mock<UserKeypairsRepository>();
		redis.get.mockResolvedValue(JSON.stringify(legacyKeypair));
		const service = new UserKeypairService(redis, repository);

		try {
			const result = await service.getUserKeypair(userId);
			expect(result).toEqual(normalizedKeypair);
			expect(await service.getUserKeypair(userId)).toBe(result);
			expect(redis.get).toHaveBeenCalledExactlyOnceWith(redisKey);
			expect(redis.set).not.toHaveBeenCalled();
			expect(repository.findOneByOrFail).not.toHaveBeenCalled();
		} finally {
			service.dispose();
		}
	});

	test('preserves public key serving when a DB row has a corrupt or empty private key', async () => {
		const redis = mock<Redis>();
		const repository = mock<UserKeypairsRepository>();
		const corruptKeypair: MiUserKeypair = { ...legacyKeypair, privateKey: '' };
		redis.get.mockResolvedValue(null);
		repository.findOneByOrFail.mockResolvedValue({ ...corruptKeypair });
		const service = new UserKeypairService(redis, repository);

		try {
			const result = await service.getUserKeypair(userId);
			expect(result.publicKey).toBe(legacyKeypair.publicKey);
			expect(result.privateKey).toBe('');
		} finally {
			service.dispose();
		}
	});

	test('preserves public key serving when a Redis entry has a missing or corrupt private key', async () => {
		const redis = mock<Redis>();
		const repository = mock<UserKeypairsRepository>();
		redis.get.mockResolvedValue(JSON.stringify({ userId, user: null, publicKey: legacyKeypair.publicKey }));
		const service = new UserKeypairService(redis, repository);

		try {
			const result = await service.getUserKeypair(userId);
			expect(result.publicKey).toBe(legacyKeypair.publicKey);
			expect(repository.findOneByOrFail).not.toHaveBeenCalled();
		} finally {
			service.dispose();
		}
	});
});
