/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Redis } from 'ioredis';
import { In } from 'typeorm';
import { expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { entity } from '@/core/chart/charts/entities/per-user-pv.js';
import { MiUser } from '@/models/User.js';
import { createPostgresDataSource } from '@/postgres.js';
import { post, signup, successfulApiCall } from '../utils.js';

const pvExclusionsKey = 'explore:pvExclusions';

test('active PV exclusions fill the Explore page from the remaining rankings', async ({ onTestFinished }) => {
	const topUser = await signup({ username: 'user_1' });
	const expiredUser = await signup({ username: 'user_2' });
	const nextUser = await signup({ username: 'user_3' });
	const lastUser = await signup({ username: 'user_4' });
	const config = loadConfig();
	const db = await createPostgresDataSource(config).setOptions({ synchronize: false, dropSchema: false }).initialize();
	const date = (Math.floor(Date.now() / 3_600_000) - 1) * 3600;
	const chart = db.getRepository(entity.hour);
	const rankings = [
		{ group: topUser.id, date, ___upv_user: 40, ___upv_visitor: 10, ___pv_user: 100 },
		{ group: expiredUser.id, date, ___upv_user: 35 },
		{ group: nextUser.id, date, ___upv_user: 20 },
		{ group: lastUser.id, date, ___upv_user: 10 },
	];
	onTestFinished(async () => {
		try {
			await chart.delete({ date, group: In(rankings.map(row => row.group)) });
		} finally {
			await db.destroy();
		}
	});
	await chart.insert(rankings);

	const listUsers = async (sort: '+pv' | '-pv' | '+createdAt', limit: number, offset = 0) => {
		const users = await successfulApiCall({ endpoint: 'users', parameters: { sort, limit, offset }, user: undefined });
		return users.map(user => user.id);
	};
	await expect(listUsers('+pv', 2)).resolves.toEqual([topUser.id, expiredUser.id]);

	const redis = new Redis(config.redis);
	try {
		const now = Date.now();
		await redis.zadd(pvExclusionsKey, now + 12 * 60 * 60 * 1000, topUser.id, now - 1, expiredUser.id);

		await expect(listUsers('+pv', 2)).resolves.toEqual([expiredUser.id, nextUser.id]);
		await expect(listUsers('+pv', 2, 1)).resolves.toEqual([nextUser.id, lastUser.id]);
		await expect(listUsers('-pv', 4)).resolves.toEqual([lastUser.id, nextUser.id, expiredUser.id, topUser.id]);
		await expect(listUsers('+createdAt', 10)).resolves.toContain(topUser.id);

		const history = await successfulApiCall({ endpoint: 'charts/user/pv', parameters: { userId: topUser.id, span: 'hour', limit: 12 }, user: undefined });
		expect(history.pv.user).toContain(100);
		const profile = await successfulApiCall({ endpoint: 'users/show', parameters: { userId: topUser.id }, user: topUser });
		expect(profile.id).toBe(topUser.id);
		expect((await post(topUser, { text: 'test note' })).userId).toBe(topUser.id);
	} finally {
		try {
			await redis.zrem(pvExclusionsKey, topUser.id, expiredUser.id);
		} finally {
			redis.disconnect();
		}
	}
});

test('paginates popular local users after applying all Explore visibility filters', async ({ onTestFinished }) => {
	const viewer = await signup({ username: 'pv_viewer' });
	const suppressed = await signup({ username: 'pv_suppressed' });
	const inactive = await signup({ username: 'pv_inactive' });
	const suspended = await signup({ username: 'pv_suspended' });
	const remote = await signup({ username: 'pv_remote' });
	const hidden = await signup({ username: 'pv_hidden' });
	const muted = await signup({ username: 'pv_muted' });
	const blocked = await signup({ username: 'pv_blocked' });
	const blocking = await signup({ username: 'pv_blocking' });
	const expired = await signup({ username: 'pv_expired' });
	const tiedA = await signup({ username: 'pv_tied_a' });
	const tiedB = await signup({ username: 'pv_tied_b' });
	const next = await signup({ username: 'pv_next' });

	await successfulApiCall({ endpoint: 'mute/create', parameters: { userId: muted.id }, user: viewer });
	await successfulApiCall({ endpoint: 'blocking/create', parameters: { userId: blocked.id }, user: viewer });
	await successfulApiCall({ endpoint: 'blocking/create', parameters: { userId: viewer.id }, user: blocking });

	const config = loadConfig();
	const db = await createPostgresDataSource(config).setOptions({ synchronize: false, dropSchema: false }).initialize();
	const users = db.getRepository(MiUser);
	const chart = db.getRepository(entity.hour);
	const now = Date.now();
	const date = (Math.floor(now / 3_600_000) - 1) * 3600;
	const rankings = [
		{ group: suppressed.id, date, ___upv_user: 90 },
		{ group: inactive.id, date, ___upv_user: 80 },
		{ group: suspended.id, date, ___upv_user: 75 },
		{ group: remote.id, date, ___upv_user: 70 },
		{ group: hidden.id, date, ___upv_user: 65 },
		{ group: muted.id, date, ___upv_user: 60 },
		{ group: blocked.id, date, ___upv_user: 55 },
		{ group: blocking.id, date, ___upv_user: 50 },
		{ group: expired.id, date, ___upv_user: 40 },
		{ group: tiedA.id, date, ___upv_user: 25 },
		{ group: tiedB.id, date, ___upv_user: 15, ___upv_visitor: 10 },
		{ group: next.id, date, ___upv_user: 10, ___pv_user: 200 },
	];
	const rankedUserIds = rankings.map(row => row.group);
	onTestFinished(async () => {
		try {
			await chart.delete({ date, group: In(rankedUserIds) });
		} finally {
			await db.destroy();
		}
	});
	await users.update(rankedUserIds, { updatedAt: new Date(now) });
	await users.update(inactive.id, { updatedAt: new Date(now - 6 * 24 * 60 * 60 * 1000) });
	await users.update(suspended.id, { isSuspended: true });
	await users.update(remote.id, { host: 'example.test' });
	await users.update(hidden.id, { isExplorable: false });
	await chart.insert(rankings);

	const listPopularLocalUsers = async (offset: number) => {
		const results = await successfulApiCall({
			endpoint: 'users',
			parameters: { sort: '+pv', state: 'alive', origin: 'local', limit: 2, offset },
			user: viewer,
		});
		return results.map(user => user.id);
	};
	const [firstTied, secondTied] = [tiedA.id, tiedB.id].sort((a, b) => a.localeCompare(b));
	const redis = new Redis(config.redis);
	try {
		await redis.zadd(pvExclusionsKey, now + 12 * 60 * 60 * 1000, suppressed.id, now - 1, expired.id);

		await expect(listPopularLocalUsers(0)).resolves.toEqual([expired.id, firstTied]);
		await expect(listPopularLocalUsers(1)).resolves.toEqual([firstTied, secondTied]);
		await expect(listPopularLocalUsers(2)).resolves.toEqual([secondTied, next.id]);
		await expect(listPopularLocalUsers(4)).resolves.toEqual([]);
	} finally {
		try {
			await redis.zrem(pvExclusionsKey, suppressed.id, expired.id);
		} finally {
			redis.disconnect();
		}
	}
});
