/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { expect, test, vi } from 'vitest';
import { cleanupFollowNotifications } from '@/cli/cleanup-follow-notifications.js';
import { loadConfig } from '@/config.js';
import { followCutoffKey } from '@/misc/follow-notification.js';
import { createPostgresDataSource } from '@/postgres.js';
import { signup } from '../utils.js';

test('both following foreign keys protect the target during PV exclusion and notification deletion', async ({ onTestFinished }) => {
	const target = await signup({ username: 'cleanup_target' });
	const other = await signup({ username: 'cleanup_other' });
	const config = loadConfig();
	const db = await createPostgresDataSource(config).setOptions({ synchronize: false, dropSchema: false }).initialize();
	onTestFinished(() => db.destroy());
	const dir = await mkdtemp(join(tmpdir(), 'cleanup-lock-'));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const redis = new Redis({ ...config.redis, keyPrefix: `cleanup-lock:${target.id}:` });
	const timeline = 'notificationTimeline:recipient';
	const exclusion = 'explore:pvExclusions';
	onTestFinished(async () => {
		try {
			await redis.del(timeline, exclusion, followCutoffKey(target.id));
		} finally {
			redis.disconnect();
		}
	});

	const writer = db.createQueryRunner('master');
	await writer.connect();
	onTestFinished(() => writer.release());
	const insert = 'INSERT INTO "following" ("id", "followerId", "followeeId") VALUES ($1, $2, $3)';
	const canFollow = async (from: string, to: string) => {
		await writer.startTransaction();
		try {
			await writer.query('SET LOCAL lock_timeout = \'100ms\'');
			await writer.query(insert, ['testfollow', from, to]);
			return true;
		} catch (error) {
			if (error instanceof Error && 'code' in error && error.code === '55P03') return false;
			throw error;
		} finally {
			await writer.rollbackTransaction();
		}
	};

	const cutoffMs = Date.now();
	await redis.xadd(timeline, `${cutoffMs}-1`, 'data', JSON.stringify({ type: 'follow', notifierId: target.id }));
	const writes: { key: string; allowed: boolean }[] = [];
	const evalScript = redis.eval.bind(redis);
	vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
		const key = String(args[2]);
		const allowed = key === exclusion ? await canFollow(target.id, other.id) : await canFollow(other.id, target.id);
		writes.push({ key, allowed });
		return evalScript(...args);
	});

	await expect(cleanupFollowNotifications(redis, db, {
		userId: target.id, cutoffMs, backupPath: join(dir, 'notifications.ndjson'),
	}, new AbortController().signal)).resolves.toMatchObject({ deleted: 1, remaining: 0 });
	expect(writes).toEqual([{ key: exclusion, allowed: false }, { key: timeline, allowed: false }]);
	expect(await canFollow(target.id, other.id)).toBe(true);
	expect(await canFollow(other.id, target.id)).toBe(true);
});
