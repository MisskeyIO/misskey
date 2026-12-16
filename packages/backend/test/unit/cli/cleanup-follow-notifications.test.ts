/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { appendFile, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { cleanupFollowNotifications, parseCleanupFollowNotificationsArgs } from '@/cli/cleanup-follow-notifications.js';
import { loadConfig } from '@/config.js';
import { appendFollowNotification, followCutoffKey, followWriteLifetimeMs, readFollowForDispatch } from '@/misc/follow-notification.js';
import type { RedisOptions } from 'ioredis';
import type { DataSource, QueryRunner } from 'typeorm';

const userId = 'testuser01';
const cutoff = '2026-01-02T03:04:05.006+09:00';
const cutoffMs = Date.parse(cutoff);
const signal = new AbortController().signal;
const eligible = { host: null, inRecovery: false, hasFollowing: false, hasFollowers: false };
const dryArgs = ['--user-id', userId, '--cutoff', cutoff];

function primary() {
	const db = mock<DataSource>();
	const runner = mock<QueryRunner>();
	vi.mocked(db.createQueryRunner).mockReturnValue(runner);
	vi.mocked(runner.query).mockResolvedValue([eligible]);
	return { db, runner };
}

function dryRun() {
	return parseCleanupFollowNotificationsArgs(dryArgs);
}

function apply(backupPath: string) {
	return parseCleanupFollowNotificationsArgs([...dryArgs, '--apply', '--confirm-user-id', userId, '--backup', backupPath]);
}

function follow(notifierId = userId, createdAt = new Date(cutoffMs).toISOString()) {
	return JSON.stringify({ type: 'follow', notifierId, createdAt });
}

describe('cleanup-follow-notifications arguments', () => {
	test('converts an explicit offset to milliseconds and defaults to counting', () => {
		expect(parseCleanupFollowNotificationsArgs(dryArgs, cutoffMs)).toEqual({ userId, cutoffMs });
	});

	test.each(['', 'invalid id', 'a'.repeat(33)])('rejects an invalid target ID %j', id => {
		expect(() => parseCleanupFollowNotificationsArgs(['--user-id', id, '--cutoff', cutoff])).toThrow('--user-id');
	});

	test('requires the cutoff even in count-only mode', () => {
		expect(() => parseCleanupFollowNotificationsArgs(['--user-id', userId])).toThrow('--cutoff');
	});

	test('accepts midnight UTC at cutoff zero', () => {
		expect(parseCleanupFollowNotificationsArgs(['--user-id', userId, '--cutoff', '1970-01-01T09:00:00+09:00'], 0))
			.toEqual({ userId, cutoffMs: 0 });
	});

	test.each([
		'2026-01-02T03:04:05',
		'2026-01-02',
		'2026-02-30T03:04:05Z',
		'2026-01-02T24:00:00Z',
		'2026-01-02T03:04:05+01:60',
		'2026-01-02T03:04:05.007+09:00',
	])('rejects the invalid or future cutoff %s', value => {
		expect(() => parseCleanupFollowNotificationsArgs(['--user-id', userId, '--cutoff', value], cutoffMs)).toThrow('--cutoff');
	});

	test.each([
		['--apply'],
		['--apply', '--confirm-user-id', 'testuser02', '--backup', 'dummy.ndjson'],
		['--backup', 'dummy.ndjson'],
		['--user-id', 'testuser02'],
		['--unknown'],
		['positional'],
	])('rejects incomplete or ambiguous flags %j', (...flags) => {
		expect(() => parseCleanupFollowNotificationsArgs([...dryArgs, ...flags])).toThrow();
	});
});

describe('cleanup-follow-notifications primary check and scan', () => {
	test.each([true, null, undefined])('requires a confirmed primary before scanning (inRecovery=%s)', async inRecovery => {
		const { db, runner } = primary();
		vi.mocked(runner.query).mockResolvedValue([{ ...eligible, inRecovery }]);
		const redis = mock<Redis>();
		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).rejects.toThrow('database primary');
		expect(runner.query).toHaveBeenCalledWith(expect.stringContaining('pg_catalog.pg_is_in_recovery()'), [userId]);
		expect(runner.release).toHaveBeenCalledOnce();
		expect(redis.scan).not.toHaveBeenCalled();
		expect(redis.eval).not.toHaveBeenCalled();
	});

	test.each([[], [{ ...eligible, host: 'example.invalid' }], [{ ...eligible, hasFollowing: true }], [{ ...eligible, hasFollowers: true }]])(
		'rejects missing, remote, or nonzero relationships on the primary',
		async (...target) => {
			const { db, runner } = primary();
			vi.mocked(runner.query).mockResolvedValue(target);
			const redis = mock<Redis>();
			await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).rejects.toThrow('target must');
			expect(db.createQueryRunner).toHaveBeenCalledWith('master');
			expect(runner.query).toHaveBeenCalledWith(expect.stringContaining('"followerId" = $1'), [userId]);
			expect(runner.query).toHaveBeenCalledWith(expect.stringContaining('"followeeId" = $1'), [userId]);
			expect(runner.release).toHaveBeenCalledOnce();
			expect(redis.scan).not.toHaveBeenCalled();
			expect(redis.eval).not.toHaveBeenCalled();
		},
	);

	test('stops before scanning when the server does not return a script identifier', async () => {
		const { db } = primary();
		const redis = mock<Redis>({ options: {} });
		vi.mocked(redis.script).mockResolvedValue(null);
		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).rejects.toThrow('script identifier');
		expect(redis.scan).not.toHaveBeenCalled();
		expect(redis.callBuffer).not.toHaveBeenCalled();
		expect(redis.eval).not.toHaveBeenCalled();
	});

	test('validates candidates again and does not retry an ordinary scan error', async () => {
		const { db } = primary();
		const redis = mock<Redis>({ options: { keyPrefix: '' } });
		const key = 'notificationTimeline:recipient';
		vi.mocked(redis.script).mockResolvedValue('loaded-script-id');
		vi.mocked(redis.scan).mockResolvedValue(['0', [key]]);
		const candidates = ['null', follow('other'), JSON.stringify({ type: 'follow', notifierId: userId, createdAt: null }), follow()];
		vi.mocked(redis.callBuffer)
			.mockResolvedValueOnce([Buffer.alloc(0), 0, candidates.map(data => [Buffer.from(data)])])
			.mockRejectedValueOnce(new Error('connection interrupted'));

		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 1, malformed: 2 });
		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).rejects.toThrow('scanning notification streams');
		expect(redis.callBuffer).toHaveBeenCalledTimes(2);
		expect(redis.eval).not.toHaveBeenCalled();
	});

	test('advances past empty SCAN pages, deduplicates keys and pages a boundary sequence exactly', async () => {
		const { db } = primary();
		const redis = mock<Redis>({ options: { keyPrefix: '*test?:' } });
		const prefix = '*test?:notificationTimeline:';
		const cursor = '18446744073709551615';
		const maxSequence = '18446744073709551615';
		const data = Buffer.from(follow());
		const fullPage = Array.from({ length: 128 }, () => [data]);
		vi.mocked(redis.scan)
			.mockResolvedValueOnce([cursor, []])
			.mockResolvedValueOnce(['1', [prefix + 'old-recipient']])
			.mockResolvedValueOnce(['0', [prefix + 'old-recipient', 'other:notificationTimeline:ignored']]);
		vi.mocked(redis.script).mockResolvedValue('loaded-script-id');
		vi.mocked(redis.callBuffer)
			.mockRejectedValueOnce(new Error('NOSCRIPT No matching script.'))
			.mockResolvedValueOnce([Buffer.from(`${cutoffMs - 1}-${maxSequence}`), 0, fullPage, Buffer.from(`${cutoffMs}-${maxSequence}`)])
			.mockResolvedValueOnce([Buffer.alloc(0), 0, [[data]]]);
		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 129, malformed: 0 });
		expect(redis.scan).toHaveBeenNthCalledWith(2, cursor, 'MATCH', '\\*test\\?:notificationTimeline:*', 'COUNT', 256);
		expect(redis.script).toHaveBeenCalledExactlyOnceWith('LOAD', expect.stringContaining('XRANGE'));
		expect(redis.callBuffer).toHaveBeenNthCalledWith(1, 'evalsha', 'loaded-script-id', 1,
			'notificationTimeline:old-recipient', '-', '+', 128, userId, '0', cutoffMs);
		expect(redis.callBuffer).toHaveBeenNthCalledWith(2, 'eval', expect.stringContaining('XRANGE'), 1,
			'notificationTimeline:old-recipient', '-', '+', 128, userId, '0', cutoffMs);
		expect(redis.callBuffer).toHaveBeenNthCalledWith(3, 'evalsha', 'loaded-script-id', 1,
			'notificationTimeline:old-recipient', `${cutoffMs}-0`, `${cutoffMs}-${maxSequence}`, 128, userId, '0', cutoffMs);
		expect(redis.callBuffer).toHaveBeenCalledTimes(3);
		expect(redis.xrangeBuffer).not.toHaveBeenCalled();
		expect(redis.eval).not.toHaveBeenCalled();
	});
});

describe('cleanup-follow-notifications on Redis', () => {
	let workdir: string;
	let backupPath: string;
	let redis: Redis;
	let connectedClient: Redis | undefined;
	let timeline: string;
	let prefix: string;
	const oldId = `${cutoffMs - 1}-1`;
	const nextId = `${cutoffMs + 1}-1`;
	const boundaryId = `${cutoffMs}-18446744073709551615`;
	const exclusion = 'explore:pvExclusions';

	beforeEach(async () => {
		workdir = await mkdtemp(join(tmpdir(), 'misskey-cleanup-test-'));
		backupPath = join(workdir, 'backup.ndjson');
		prefix = `${workdir}:[?]*:`;
		const port = process.env.MISSKEY_CLEANUP_TEST_REDIS_PORT;
		const options: RedisOptions = port === undefined ? loadConfig().redis : { host: '127.0.0.1', port: Number(port) };
		if (!options.host || !['127.0.0.1', 'localhost', '::1'].includes(options.host) || options.path || options.sentinels) {
			throw new Error('Cleanup tests require the local test Redis or MISSKEY_CLEANUP_TEST_REDIS_PORT.');
		}
		if (!options.port || !Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
			throw new Error('Cleanup tests require a valid local Redis port.');
		}
		redis = new Redis({ ...options, keyPrefix: prefix, retryStrategy: () => null, connectTimeout: 3000, lazyConnect: true });
		connectedClient = redis;
		await redis.connect();
		timeline = 'notificationTimeline:old-recipient';
	});

	afterEach(async () => {
		try {
			if (connectedClient?.status !== 'ready') return;
			const pattern = prefix.replace(/[\\*?[\]]/g, '\\$&') + '*';
			let cursor = '0';
			do {
				const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 128);
				cursor = nextCursor;
				const ownKeys = keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
				if (ownKeys.length) await redis.del(...ownKeys);
			} while (cursor !== '0');
		} finally {
			connectedClient?.disconnect();
			connectedClient = undefined;
			await rm(workdir, { recursive: true, force: true });
		}
	});

	test('backs up only matched rows byte-for-byte and preserves other entries and read pointers', async () => {
		const { db, runner } = primary();
		const data = follow();
		const binary = Buffer.from([0xff, 0x00]);
		await redis.xadd(timeline, oldId, 'extra', binary, 'data', data);
		await redis.xadd(timeline, `${cutoffMs - 1}-2`, 'data', follow('testuser02'));
		await redis.xadd(timeline, `${cutoffMs - 1}-3`, 'data', JSON.stringify({ type: 'mention', notifierId: userId }));
		await redis.xadd(timeline, `${cutoffMs - 1}-4`, 'data', '{invalid');
		await redis.xadd(timeline, `${cutoffMs - 1}-5`, 'data', data, 'data', data);
		await redis.xadd(timeline, `${cutoffMs - 1}-6`, 'unrelated', data);
		await redis.xadd(timeline, `${cutoffMs - 1}-7`, 'data', 'null');
		await redis.xadd(timeline, `${cutoffMs - 1}-8`, 'data', follow(userId, new Date(cutoffMs + 1).toISOString()));
		await redis.xadd(timeline, boundaryId, 'data', data);
		await redis.xadd(timeline, nextId, 'data', follow(userId, new Date(cutoffMs + 1).toISOString()));
		await redis.xadd('notificationTimeline:second-old-recipient', oldId, 'data', data);
		await redis.set('latestReadNotification:old-recipient', boundaryId);
		const otherNamespace = redis.duplicate({ keyPrefix: prefix + 'unrelated:' });
		try {
			await otherNamespace.xadd(timeline, oldId, 'data', data);
			const expired = Date.now() - 100;
			const later = Date.now() + 13 * 60 * 60 * 1000;
			await redis.zadd(exclusion, expired, 'expired-user', later, 'another-user');
			await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 3, malformed: 4 });
			expect(await redis.zscore(exclusion, userId)).toBeNull();

			const beforeApply = Date.now();
			await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).resolves.toEqual({
				matched: 3, malformed: 4, deleted: 3, changedOrMissing: 0, remaining: 0, malformedRemaining: 4,
			});
			const statements = vi.mocked(runner.query).mock.calls.map(([sql]) => sql);
			const locks = statements.filter(sql => sql.includes('FOR UPDATE')).length;
			expect(locks).toBeGreaterThanOrEqual(2);
			expect(statements.filter(sql => sql.includes('pg_is_in_recovery'))).toHaveLength(locks + 3);
			expect(runner.commitTransaction).toHaveBeenCalledTimes(locks);
			expect((await stat(backupPath)).mode & 0o777).toBe(0o600);
			const backup = (await readFile(backupPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
			expect(backup).toHaveLength(3);
			expect(backup).toContainEqual({
				key: timeline,
				id: oldId,
				fields: ['extra', binary, 'data', data].map(field => Buffer.from(field).toString('base64')),
			});
			expect((await redis.xrange(timeline, '-', '+')).map(([id]) => id)).toEqual([
				...Array.from({ length: 7 }, (_, i) => `${cutoffMs - 1}-${i + 2}`), nextId,
			]);
			expect(await redis.get('latestReadNotification:old-recipient')).toBe(boundaryId);
			expect(await otherNamespace.xlen(timeline)).toBe(1);
			const score = Number(await redis.zscore(exclusion, userId));
			expect(score).toBeGreaterThanOrEqual(beforeApply + 12 * 60 * 60 * 1000);
			expect(score).toBeLessThanOrEqual(Date.now() + 12 * 60 * 60 * 1000);
			expect(await redis.zscore(exclusion, 'expired-user')).toBeNull();
			expect(Number(await redis.zscore(exclusion, 'another-user'))).toBe(later);
			expect(await redis.pexpiretime(exclusion)).toBe(later);
		} finally {
			otherNamespace.disconnect();
		}
	});

	test('uses creation time across a retried Stream ID and preserves newer and undated late notifications', async () => {
		const { db } = primary();
		const retry = follow(userId, new Date(cutoffMs - 1).toISOString());
		const undated = JSON.stringify({ type: 'follow', notifierId: userId });
		await redis.xadd(timeline, oldId, 'data', undated);
		await redis.xadd(timeline, nextId, 'data', retry);
		await redis.xadd(timeline, `${cutoffMs + 1}-2`, 'data', follow(userId, new Date(cutoffMs + 1).toISOString()));
		await redis.xadd(timeline, `${cutoffMs + 1}-3`, 'data', undated);
		await redis.xadd(timeline, `${cutoffMs + 1}-4`, 'data', follow(userId, 'invalid'));

		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 2, malformed: 1 });
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).resolves.toMatchObject({
			matched: 2, deleted: 2, remaining: 0, malformedRemaining: 1,
		});
		const saved = (await readFile(backupPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line).id);
		expect(saved).toEqual([oldId, nextId]);
		expect((await redis.xrange(timeline, '-', '+')).map(([id]) => id)).toEqual([
			`${cutoffMs + 1}-2`, `${cutoffMs + 1}-3`, `${cutoffMs + 1}-4`,
		]);
	});

	test('pages a real Redis stream across the maximum sequence at a millisecond boundary', async () => {
		const { db } = primary();
		const maxSequence = 18446744073709551615n;
		for (let i = 0; i < 256; i++) {
			await redis.xadd(timeline, `${cutoffMs - 1}-${maxSequence - 255n + BigInt(i)}`, 'data', follow());
		}
		await redis.xadd(timeline, boundaryId, 'data', follow());
		await redis.xadd(timeline, nextId, 'data', follow());
		await redis.xadd(timeline, `${cutoffMs + 1}-2`, 'data', follow(userId, new Date(cutoffMs + 1).toISOString()));

		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 258, malformed: 0 });
		expect(await redis.xlen(timeline)).toBe(259);
	});

	test('transfers only candidate data during dry-run and verification, and strictly validates it before backup', async () => {
		const { db } = primary();
		const matching = follow(userId, '2026-01-02T03:04:05.006+09:00');
		const legacy = JSON.stringify({ type: 'follow', notifierId: userId, detail: 'é\\\"', amount: -1.25e6 });
		const invalidUtf8 = Buffer.concat([Buffer.from(legacy.slice(0, -1) + ',"extra":"'), Buffer.of(0xff), Buffer.from('"}')]);
		const rows = [
			matching,
			legacy,
			follow(userId, '2026-01-01T18:04:05.007Z'),
			follow(userId, '2025-02-29T00:00:00.000Z'),
			legacy.slice(0, -1) + ',"extra":NaN}',
			legacy.slice(0, -1) + ',"extra":01}',
			legacy.slice(0, -1) + ',"extra":"\x01"}',
			invalidUtf8,
			follow('testuser02'),
		];
		const streamRows = rows.map((data, i) => ({
			id: `${cutoffMs - 1}-${i + 1}`,
			data: Buffer.from(data),
			extra: Buffer.of(0xff, i),
		}));
		for (const { id, data, extra } of streamRows) {
			await redis.xadd(timeline, id, 'extra', extra, 'data', data);
		}
		const replies: unknown[] = [];
		const callBuffer = redis.callBuffer.bind(redis);
		vi.spyOn(redis, 'callBuffer').mockImplementation(async (...args: Parameters<Redis['callBuffer']>) => {
			const reply = await callBuffer(...args);
			replies.push(reply);
			return reply;
		});
		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 2, malformed: 5 });
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).resolves.toMatchObject({
			matched: 2, malformed: 5, deleted: 2, remaining: 0, malformedRemaining: 5,
		});
		const candidates = streamRows.slice(0, -1);
		expect(replies).toEqual([
			[Buffer.alloc(0), 0, candidates.map(({ data }) => [data])],
			[Buffer.alloc(0), 0, candidates.map(({ id, data, extra }) => [
				Buffer.from(id), [Buffer.from('extra'), extra, Buffer.from('data'), data], 3,
			])],
			[Buffer.alloc(0), 0, candidates.slice(2).map(({ data }) => [data])],
		]);
		const backup = (await readFile(backupPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
		expect(backup).toEqual(candidates.slice(0, 2).map(({ id, data, extra }) => ({
			key: timeline,
			id,
			fields: [Buffer.from('extra'), extra, Buffer.from('data'), data].map(field => field.toString('base64')),
		})));
	});

	test('respects the precise cutoff for UTF-8 BOM payloads with sub-millisecond timestamps', async () => {
		const { db } = primary();
		const data = Buffer.from('\uFEFF' + follow(userId, '2026-01-01T18:04:05.0059Z'));
		const newer = Buffer.from('\uFEFF' + follow(userId, '2026-01-02T03:04:05.0060001+09:00'));
		await redis.xadd(timeline, oldId, 'data', data);
		await redis.xadd(timeline, boundaryId, 'data', newer);

		await expect(cleanupFollowNotifications(redis, db, dryRun(), signal)).resolves.toEqual({ matched: 1, malformed: 0 });
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).resolves.toMatchObject({
			matched: 1, malformed: 0, deleted: 1, remaining: 0,
		});
		expect(await redis.xrangeBuffer(timeline, '-', '+')).toEqual([[Buffer.from(boundaryId), [Buffer.from('data'), newer]]]);
		expect(JSON.parse(await readFile(backupPath, 'utf8'))).toEqual({
			key: timeline,
			id: oldId,
			fields: [Buffer.from('data'), data].map(field => field.toString('base64')),
		});
	});

	test('rejects in-flight writes through the cutoff, preserves later and unrelated follows, and expires the cutoff', async () => {
		const { db } = primary();
		const now = Date.now();
		const key = followCutoffKey(userId);
		const row = {
			recipient: 'old-recipient', sender: userId, createdAt: now,
			streamId: `${now + 1}-1`, data: follow(userId, new Date(now).toISOString()),
		};
		await cleanupFollowNotifications(redis, db, { userId, cutoffMs: now }, signal);
		expect(await redis.exists(key)).toBe(0);
		const summary = await cleanupFollowNotifications(redis, db, { userId, cutoffMs: now, backupPath }, signal);
		expect(summary).toMatchObject({ deleted: 0, remaining: 0 });
		expect(await redis.get(key)).toBe(String(now));
		const ttl = await redis.pttl(key);
		expect(ttl).toBeGreaterThan(followWriteLifetimeMs - 30_000);
		expect(ttl).toBeLessThanOrEqual(followWriteLifetimeMs + 30_000);
		await expect(appendFollowNotification(redis, row, 100)).resolves.toBeNull();
		expect(await redis.xlen(timeline)).toBe(0);

		// A new apply with an older cutoff must not reopen a window for retries.
		await cleanupFollowNotifications(redis, db, { userId, cutoffMs: now - 1, backupPath: join(workdir, 'older.ndjson') }, signal);
		await expect(appendFollowNotification(redis, row, 100)).resolves.toBeNull();
		const later = { ...row, createdAt: now + 1, data: follow(userId, new Date(now + 1).toISOString()) };
		await expect(appendFollowNotification(redis, later, 100)).resolves.toBe(row.streamId);
		const other = { ...row, sender: 'testuser02', data: follow('testuser02', new Date(now).toISOString()), streamId: `${now + 2}-1` };
		await expect(appendFollowNotification(redis, other, 100)).resolves.toBe(other.streamId);
		expect(await redis.xlen(timeline)).toBe(2);
	});

	test('prevents an old pending write from outliving the cutoff key', async () => {
		const createdAt = Date.now() - followWriteLifetimeMs - 30_000;
		const row = {
			recipient: 'old-recipient', sender: userId, createdAt, streamId: `${Date.now()}-1`,
			data: follow(userId, new Date(createdAt).toISOString()),
		};
		expect(await redis.exists(followCutoffKey(userId))).toBe(0);
		await expect(appendFollowNotification(redis, row, 100)).resolves.toBeNull();
		expect(await redis.xlen(timeline)).toBe(0);
	});

	test('reads the exact stored row and the full read position together and suppresses dispatch as cleanup begins', async () => {
		const now = Date.now();
		const row = {
			recipient: 'old-recipient', sender: userId, createdAt: now, streamId: `${now}-18446744073709551614`,
			data: follow(userId, new Date(now).toISOString()),
		};
		await appendFollowNotification(redis, row, 100);
		await expect(readFollowForDispatch(redis, row, true)).resolves.toBe(true);
		await expect(readFollowForDispatch(redis, { ...row, data: '{}' }, true)).resolves.toBe(false);
		const readPosition = `${now}-18446744073709551615`;
		await redis.set('latestReadNotification:old-recipient', readPosition);
		await expect(readFollowForDispatch(redis, row, true)).resolves.toBe(readPosition);
		await expect(readFollowForDispatch(redis, row, false)).resolves.toBe(true);

		const { db, runner } = primary();
		const decisions: boolean[] = [];
		vi.mocked(runner.commitTransaction).mockImplementationOnce(async () => {
			// The row still exists when the first transaction is released.
			decisions.push(await redis.xlen(timeline) === 1, await readFollowForDispatch(redis, row, false) === false);
		});
		await cleanupFollowNotifications(redis, db, { userId, cutoffMs: now, backupPath }, signal);
		expect(decisions).toEqual([true, true]);
		expect(await redis.xlen(timeline)).toBe(0);
		await redis.del(followCutoffKey(userId));
		await expect(readFollowForDispatch(redis, row, false)).resolves.toBe(false);
	});

	test('sets the PV exclusion when no notifications remain', async () => {
		const { db } = primary();
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).resolves.toMatchObject({
			matched: 0, deleted: 0, remaining: 0,
		});
		expect(await readFile(backupPath, 'utf8')).toBe('');
		expect(await redis.pexpiretime(exclusion)).toBe(Number(await redis.zscore(exclusion, userId)));
	});

	test('rejects a pre-existing destination and a symlink before touching Redis', async () => {
		const { db } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		await writeFile(backupPath, 'keep this backup');
		const link = join(workdir, 'link.ndjson');
		await symlink(backupPath, link);
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('new backup');
		await expect(cleanupFollowNotifications(redis, db, apply(link), signal)).rejects.toThrow('new backup');
		expect(await readFile(backupPath, 'utf8')).toBe('keep this backup');
		expect(await redis.xlen(timeline)).toBe(1);
		expect(await redis.exists(exclusion)).toBe(0);
	});

	test.each([
		{ change: { hasFollowers: true }, error: 'zero following' },
		{ change: { inRecovery: true }, error: 'database primary' },
	])('rechecks the primary after backing up and before any Redis mutation ($error)', async ({ change, error }) => {
		const { db, runner } = primary();
		vi.mocked(runner.query).mockResolvedValueOnce([eligible]).mockResolvedValueOnce([{ id: userId }]).mockResolvedValueOnce([{ ...eligible, ...change }]);
		await redis.xadd(timeline, oldId, 'data', follow());
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow(error);
		expect(await readFile(backupPath, 'utf8')).toContain(oldId);
		expect(await redis.xlen(timeline)).toBe(1);
		expect(await redis.exists(exclusion)).toBe(0);
	});

	test('refuses a missing user at lock acquisition and releases the transaction without writing', async () => {
		const { db, runner } = primary();
		vi.mocked(runner.query).mockResolvedValueOnce([eligible]).mockResolvedValueOnce([]);
		await redis.xadd(timeline, oldId, 'data', follow());
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('existing local account');
		expect(runner.startTransaction).toHaveBeenCalledExactlyOnceWith('READ COMMITTED');
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(runner.commitTransaction).not.toHaveBeenCalled();
		expect(await redis.exists(exclusion)).toBe(0);
		expect(await redis.xlen(timeline)).toBe(1);
	});

	test('stops after a follow is committed between deletion batches and retains the full backup', async () => {
		const { db, runner } = primary();
		const entries = 65;
		for (let i = 0; i < entries; i++) {
			await redis.xadd(timeline, `${cutoffMs}-${i}`, 'data', follow());
		}
		let commits = 0;
		vi.mocked(runner.commitTransaction).mockImplementation(async () => {
			// First release is the PV exclusion, second release is the first deletion batch.
			if (++commits === 2) vi.mocked(runner.query).mockResolvedValue([{ ...eligible, hasFollowing: true }]);
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('zero following');
		expect(await redis.zscore(exclusion, userId)).not.toBeNull();
		const remaining = await redis.xlen(timeline);
		expect(remaining).toBeGreaterThanOrEqual(entries - 32);
		expect(remaining).toBeLessThan(entries);
		expect((await readFile(backupPath, 'utf8')).trim().split('\n')).toHaveLength(entries);
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(runner.release).toHaveBeenCalledTimes(4);
	});

	test('reports a follow that arrived while verifying the final state', async () => {
		const { db, runner } = primary();
		vi.mocked(runner.commitTransaction).mockImplementationOnce(async () => {
			vi.mocked(runner.query).mockResolvedValue([{ ...eligible, hasFollowers: true }]);
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('zero following');
		expect(runner.startTransaction).toHaveBeenCalledOnce();
		expect(runner.commitTransaction).toHaveBeenCalledOnce();
		expect(runner.rollbackTransaction).not.toHaveBeenCalled();
	});

	test('refuses to apply if a matching entry was returned without its backup fields', async () => {
		const { db } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		vi.spyOn(redis, 'callBuffer').mockResolvedValueOnce([Buffer.alloc(0), 0, [[Buffer.from(follow())]]]);

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('write all matching notifications');
		expect(await redis.exists(exclusion)).toBe(0);
		expect(await redis.xlen(timeline)).toBe(1);
	});

	test('does not delete a partial batch if the backup was truncated at a line boundary', async () => {
		const { db, runner } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		await redis.xadd(timeline, boundaryId, 'data', follow());
		vi.mocked(runner.commitTransaction).mockImplementationOnce(async () => {
			const [first] = (await readFile(backupPath, 'utf8')).split('\n');
			await writeFile(backupPath, first + '\n');
		});

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('read all backed-up notifications');
		expect(await redis.xlen(timeline)).toBe(2);
	});

	test.each(['truncated', 'removed'])('checks for a %s backup before deleting a complete batch', async change => {
		const { db, runner } = primary();
		for (let i = 0; i < 33; i++) await redis.xadd(timeline, `${cutoffMs}-${i}`, 'data', follow());
		vi.mocked(runner.commitTransaction).mockImplementationOnce(async () => {
			if (change === 'removed') {
				await rm(backupPath);
			} else {
				const lines = (await readFile(backupPath, 'utf8')).split('\n');
				await writeFile(backupPath, lines.slice(0, 32).join('\n') + '\n');
			}
		});

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('removed or truncated');
		expect(runner.startTransaction).toHaveBeenCalledOnce();
		expect(await redis.xlen(timeline)).toBe(33);
	});

	test.each(['truncated', 'removed'])('keeps a single notification if the backup is %s while waiting for the deletion lock', async change => {
		const { db, runner } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		let lockCount = 0;
		vi.mocked(runner.query).mockImplementation(async sql => {
			if (sql.includes('FOR UPDATE') && ++lockCount === 2) {
				if (change === 'removed') await rm(backupPath);
				else await writeFile(backupPath, '');
			}
			return [eligible];
		});

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('removed or truncated');
		expect(lockCount).toBe(2);
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(await redis.xlen(timeline)).toBe(1);
	});

	test('checks the backup under the lock even before excluding an account with zero matching notifications', async () => {
		const { db, runner } = primary();
		vi.mocked(runner.startTransaction).mockImplementationOnce(() => rm(backupPath));
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('removed or truncated');
		expect(await redis.exists(exclusion)).toBe(0);
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
	});

	test('stops before the next deletion if the backup disappears during a batch', async () => {
		const { db } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		await redis.xadd(timeline, boundaryId, 'data', follow());
		const evalScript = redis.eval.bind(redis);
		vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
			const result = await evalScript(...args);
			if (args.includes(oldId)) await rm(backupPath);
			return result;
		});

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('removed or truncated');
		expect((await redis.xrange(timeline, '-', '+')).map(([id]) => id)).toEqual([boundaryId]);
	});

	test('rejects invalid Redis time without changing an exclusion or notification', async () => {
		const { db } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		vi.spyOn(redis, 'time').mockResolvedValueOnce([]);
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('Invalid Redis server time');
		expect(await redis.exists(exclusion)).toBe(0);
		expect(await redis.xlen(timeline)).toBe(1);
	});

	test.each(['exclusion', 'deletion'])('rejects a timed-out %s reaching Redis after the primary lock is released', async operation => {
		const { db, runner } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		const evalScript = redis.eval.bind(redis);
		let delayed: (() => Promise<unknown>) | undefined;
		vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
			if (args[2] !== (operation === 'exclusion' ? exclusion : timeline)) return evalScript(...args);
			// The socket has accepted the write, but the response deadline expires first.
			delayed = () => evalScript(...args);
			throw new Error('Command timed out');
		});
		let result: unknown;
		vi.mocked(runner.rollbackTransaction).mockImplementation(async () => {
			// A new follow can commit as soon as the lock is released.
			result = await delayed?.();
		});

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('Redis');
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(result).toBe(-1);
		expect(await redis.xlen(timeline)).toBe(1);
		expect(await redis.exists(exclusion)).toBe(operation === 'exclusion' ? 0 : 1);
	});

	test.each(['exclusion', 'deletion'])('revokes an outstanding %s over a separate connection when the primary lock is lost', async operation => {
		const { db } = primary();
		const abort = new AbortController();
		await redis.xadd(timeline, oldId, 'data', follow());
		const cancelled = Promise.withResolvers<void>();
		const control = redis.duplicate({ lazyConnect: true });
		const duplicate = vi.spyOn(redis, 'duplicate').mockReturnValueOnce(control);
		const disconnect = control.disconnect.bind(control);
		vi.spyOn(control, 'disconnect').mockImplementation(() => {
			disconnect();
			cancelled.resolve();
		});
		const execute = redis.eval.bind(redis);
		let mutation: unknown;
		let ttl: number | undefined;
		vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
			if (args[2] !== (operation === 'exclusion' ? exclusion : timeline)) return execute(...args);
			// Delay the original socket until the independent cancellation has reached Redis.
			abort.abort();
			await cancelled.promise;
			const marker = String(args[1 + Number(args[1])]);
			ttl = await redis.pttl(marker);
			mutation = await execute(...args);
			return mutation;
		});
		try {
			await expect(cleanupFollowNotifications(redis, db, apply(backupPath), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
			expect(control.disconnect).toHaveBeenCalledOnce();
			// A cancellation must not reconnect after the original write expires.
			expect(duplicate).toHaveBeenCalledOnce();
			const [options] = duplicate.mock.calls[0];
			expect(options?.retryStrategy?.(1)).toBeNull();
			expect(options?.sentinelRetryStrategy?.(1)).toBeNull();
			expect(mutation).toBe(-2);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(1000);
			expect(await redis.xlen(timeline)).toBe(1);
			expect(await redis.exists(exclusion)).toBe(operation === 'exclusion' ? 0 : 1);
		} finally {
			disconnect();
		}
	});

	test('uses the Redis clock to reject an expired write even with a prompt reply', async () => {
		const { db, runner } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		vi.spyOn(redis, 'time').mockResolvedValueOnce([1, 0]);

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('expired');
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(await redis.exists(exclusion)).toBe(0);
		expect(await redis.xlen(timeline)).toBe(1);
	});

	test('keeps the backup and notification if Redis cannot confirm the PV exclusion', async () => {
		const { db, runner } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		const writes = vi.spyOn(redis, 'eval').mockResolvedValueOnce(0);

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('PV exclusion expiration');
		expect(writes).toHaveBeenCalledOnce();
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(await readFile(backupPath, 'utf8')).toContain(oldId);
		expect(await redis.xlen(timeline)).toBe(1);
	});

	test('stops on an unexpected deletion result instead of treating it as success', async () => {
		const { db, runner } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		await redis.xadd(timeline, boundaryId, 'data', follow());
		const evalScript = redis.eval.bind(redis);
		const writes = vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
			return args.includes(oldId) ? 2 : evalScript(...args);
		});

		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toThrow('Unexpected response');
		expect(writes).toHaveBeenCalledTimes(2);
		expect(runner.rollbackTransaction).toHaveBeenCalledOnce();
		expect(await redis.xlen(timeline)).toBe(2);
	});

	test('rejects a backup row changed to reference a different stream', async () => {
		const { db, runner } = primary();
		const otherTimeline = 'notificationTimeline:other-recipient';
		await redis.xadd(timeline, oldId, 'data', follow());
		vi.mocked(runner.query).mockResolvedValueOnce([eligible]).mockResolvedValueOnce([{ id: userId }]).mockImplementationOnce(async () => {
			await redis.xadd(otherTimeline, oldId, 'data', follow());
			const original = await readFile(backupPath, 'utf8');
			await writeFile(backupPath, original.replace(timeline, otherTimeline));
			return [eligible];
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal))
			.rejects.toThrow('The notification backup changed after it was written.');
		expect(await redis.xlen(timeline)).toBe(1);
		expect(await redis.xlen(otherTimeline)).toBe(1);
	});

	test('reports a late retry but does not process rows appended to the backup after the snapshot', async () => {
		const { db, runner } = primary();
		const otherTimeline = 'notificationTimeline:other-recipient';
		const data = follow();
		await redis.xadd(timeline, oldId, 'data', data);
		const evalSpy = vi.spyOn(redis, 'eval');
		vi.mocked(runner.query).mockResolvedValueOnce([eligible]).mockResolvedValueOnce([{ id: userId }]).mockImplementationOnce(async () => {
			await redis.xadd(otherTimeline, nextId, 'data', data);
			await appendFile(backupPath, JSON.stringify({
				key: otherTimeline, id: nextId, fields: ['data', data].map(field => Buffer.from(field).toString('base64')),
			}) + '\n');
			return [eligible];
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal))
			.rejects.toMatchObject({ counts: { matched: 1, deleted: 1, changedOrMissing: 0, remaining: 1 } });
		expect(evalSpy.mock.calls.flat()).not.toContain(otherTimeline);
		expect(await redis.xlen(otherTimeline)).toBe(1);
	});

	test('preserves a replacement at the same ID and returns nonzero when matching rows arrive during apply', async () => {
		const { db, runner } = primary();
		const otherOldId = `${cutoffMs - 1}-2`;
		const replacement = JSON.stringify({ type: 'follow', notifierId: userId, id: 'replacement' });
		await redis.xadd(timeline, oldId, 'data', follow());
		await redis.xadd(timeline, otherOldId, 'data', follow());
		vi.mocked(runner.query).mockResolvedValueOnce([eligible]).mockResolvedValueOnce([{ id: userId }]).mockImplementationOnce(async () => {
			await redis.del(timeline);
			await redis.xadd(timeline, oldId, 'data', follow('testuser02'));
			await redis.xadd(timeline, otherOldId, 'data', replacement);
			await redis.xadd(timeline, boundaryId, 'data', follow());
			return [eligible];
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal)).rejects.toMatchObject({
			counts: { matched: 2, deleted: 0, changedOrMissing: 2, remaining: 2 },
		});
		expect((await redis.xrange(timeline, oldId, otherOldId)).map(([, fields]) => fields[1])).toEqual([
			follow('testuser02'), replacement,
		]);
		expect(await redis.xlen(timeline)).toBe(3);
	});

	test('keeps a complete backup on interruption and safely retries remaining rows with a new file', async () => {
		const { db } = primary();
		const abort = new AbortController();
		await redis.xadd(timeline, oldId, 'data', follow());
		await redis.xadd(timeline, boundaryId, 'data', follow());
		const evalScript = redis.eval.bind(redis);
		const evalSpy = vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
			const result = await evalScript(...args);
			if (args.includes(oldId)) abort.abort();
			return result;
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
		expect(await readFile(backupPath, 'utf8')).toEqual(expect.stringContaining(boundaryId));
		expect(await redis.xlen(timeline)).toBe(1);
		evalSpy.mockRestore();
		await expect(cleanupFollowNotifications(redis, db, apply(join(workdir, 'retry.ndjson')), signal)).resolves.toMatchObject({
			matched: 1, deleted: 1, remaining: 0,
		});
	});

	test('propagates Redis failure after a partial apply and keeps the backup', async () => {
		const { db } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		await redis.xadd(timeline, boundaryId, 'data', follow());
		const evalScript = redis.eval.bind(redis);
		vi.spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<Redis['eval']>) => {
			if (args.includes(boundaryId)) throw new Error('Injected Redis failure');
			return evalScript(...args);
		});
		await expect(cleanupFollowNotifications(redis, db, apply(backupPath), signal))
			.rejects.toThrow(/^Follow notification cleanup failed while deleting a backed-up notification in Redis\.$/);
		expect((await readFile(backupPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line).id)).toEqual([oldId, boundaryId]);
		expect((await redis.xrange(timeline, '-', '+')).map(([id]) => id)).toEqual([boundaryId]);
	});

	test('allows two concurrent applies, each with its own backup', async () => {
		const { db } = primary();
		await redis.xadd(timeline, oldId, 'data', follow());
		const summaries = await Promise.all([
			cleanupFollowNotifications(redis, db, apply(backupPath), signal),
			cleanupFollowNotifications(redis, db, apply(join(workdir, 'concurrent.ndjson')), signal),
		]);
		expect(summaries.reduce((total, report) => total + ('deleted' in report ? report.deleted : 0), 0)).toBe(1);
		expect(summaries).toEqual([expect.objectContaining({ remaining: 0 }), expect.objectContaining({ remaining: 0 })]);
		expect(await redis.xlen(timeline)).toBe(0);
	});
});
