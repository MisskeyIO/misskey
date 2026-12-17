/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { FollowingsRepository, InstancesRepository, MiRepository } from '@/models/_.js';
import { loadConfig } from '@/config.js';
import { LoggerService } from '@/core/LoggerService.js';
import { ChartLoggerService } from '@/core/chart/ChartLoggerService.js';
import FederationChart from '@/core/chart/charts/federation.js';
import { entity } from '@/core/chart/charts/entities/federation.js';
import { MiDriveFile, MiDriveFolder, MiFollowing, MiInstance, MiMeta, MiUser, miRepository } from '@/models/_.js';
import type { Redis } from 'ioredis';

type Counts = Record<'pub' | 'sub' | 'pubsub' | 'pubActive' | 'subActive', number>;
type Follow = [followerHost: string | null, followeeHost: string | null, isFollowerHibernated?: boolean];
type Instance = Pick<MiInstance, 'host'> & Partial<Pick<MiInstance, 'suspensionState' | 'isNotResponding'>>;

describe('FederationChart minor tick', () => {
	const dbSchema = `federation_chart_${randomUUID().replaceAll('-', '')}`;
	const hour = new Date('2000-01-02T13:00:00Z');
	const day = new Date('2000-01-02T00:00:00Z');
	const chartTables = [entity.hour.options.tableName, entity.day.options.tableName];
	const { db: config } = loadConfig();
	const db = new DataSource({
		type: 'postgres',
		host: config.host,
		port: config.port,
		username: config.user,
		password: config.pass,
		database: config.db,
		schema: dbSchema,
		extra: { ...config.extra, options: `-c search_path=${dbSchema}` },
		installExtensions: false,
		entities: [MiFollowing, MiInstance, MiUser, MiDriveFile, MiDriveFolder, entity.hour, entity.day],
	});

	let schemaCreated = false;
	let chart: FederationChart;
	let meta: MiMeta;
	let followings: FollowingsRepository;
	let instances: InstancesRepository;
	let followingNumber: number;

	beforeAll(async () => {
		await db.initialize();
		await db.query(`CREATE SCHEMA "${dbSchema}"`);
		schemaCreated = true;
		await db.synchronize();
		followings = db.getRepository(MiFollowing).extend(miRepository as MiRepository<MiFollowing>);
		instances = db.getRepository(MiInstance).extend(miRepository as MiRepository<MiInstance>);
	});

	afterAll(async () => {
		if (!db.isInitialized) return;
		try {
			if (schemaCreated) await db.query(`DROP SCHEMA "${dbSchema}" CASCADE`);
		} finally {
			await db.destroy();
		}
	});

	beforeEach(async () => {
		await Promise.all([
			followings.clear(),
			instances.clear(),
			db.getRepository(entity.hour).clear(),
			db.getRepository(entity.day).clear(),
		]);
		await db.getRepository(MiUser).deleteAll();
		followingNumber = 0;
		meta = new MiMeta();
		meta.blockedHosts = [];

		const redis = mock<Redis>();
		redis.set.mockResolvedValue('OK');
		redis.get.mockResolvedValue(null);
		chart = new FederationChart(db, meta, redis, followings, instances, new ChartLoggerService(new LoggerService()));

		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(hour);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function addFollowings(...pairs: Follow[]): Promise<void> {
		const rows = pairs.map(([followerHost, followeeHost, isFollowerHibernated = false]) => {
			const number = ++followingNumber;
			return {
				id: `following-${number}`,
				followerId: `follower-${number}`,
				followeeId: `followee-${number}`,
				followerHost,
				followeeHost,
				isFollowerHibernated,
			};
		});
		await db.getRepository(MiUser).insert(rows.flatMap(({ followerId, followeeId, followerHost, followeeHost }) => [
			{ id: followerId, username: followerId, usernameLower: followerId, host: followerHost },
			{ id: followeeId, username: followeeId, usernameLower: followeeId, host: followeeHost },
		]));
		await followings.insert(rows);
	}

	async function addInstances(...entries: (string | Instance)[]): Promise<void> {
		await instances.insert(entries.map((entry, index) => ({
			id: `instance-${index + 1}`,
			firstRetrievedAt: day,
			...(typeof entry === 'string' ? { host: entry } : entry),
		})));
	}

	async function expectTick(expected: Counts): Promise<void> {
		const logQuery = vi.spyOn(db.logger, 'logQuery');
		try {
			await chart.tick(false);
			const reads = logQuery.mock.calls.filter(([sql]) => /^\s*(SELECT|WITH)\b/i.test(sql) &&
				!chartTables.some(table => sql.includes(`"${table}"`)));
			expect(reads).toHaveLength(1);
		} finally {
			logQuery.mockRestore();
		}

		for (const span of ['hour', 'day'] as const) {
			const date = (span === 'hour' ? hour : day).getTime() / 1000;
			expect(await db.getRepository(entity[span]).countBy({ date })).toBe(1);
			expect(await chart.getChart(span, 1, null)).toMatchObject({
				pub: [expected.pub],
				sub: [expected.sub],
				pubsub: [expected.pubsub],
				pubActive: [expected.pubActive],
				subActive: [expected.subActive],
			});
		}
	}

	test('writes zero counts for an empty federation', async () => {
		await expectTick({ pub: 0, sub: 0, pubsub: 0, pubActive: 0, subActive: 0 });
	});

	test('counts distinct follower hosts as pub and followee hosts as sub', async () => {
		await addInstances(
			'pub.example', 'sub-a.example', 'sub-b.example', 'mutual.example',
			'remote-follower.example', 'remote-followee.example', 'unconnected.example',
			'Case.example', 'case.example',
			{ host: 'offline.example', isNotResponding: true },
			{ host: 'manual.example', suspensionState: 'manuallySuspended' },
			{ host: 'gone.example', suspensionState: 'goneSuspended' },
			{ host: 'auto.example', suspensionState: 'autoSuspendedForNotResponding' },
		);
		await addFollowings(
			[null, null],
			['pub.example', null],
			['pub.example', null],
			[null, 'sub-a.example'],
			[null, 'sub-a.example'],
			[null, 'sub-b.example'],
			['mutual.example', null],
			[null, 'mutual.example'],
			['remote-follower.example', 'remote-followee.example', true],
			['Case.example', 'case.example'],
			['offline.example', 'offline.example'],
			['unregistered.example', 'unregistered.example'],
			['manual.example', 'manual.example'],
			['gone.example', 'gone.example'],
			['auto.example', 'auto.example'],
		);

		await expectTick({ pub: 6, sub: 7, pubsub: 3, pubActive: 4, subActive: 5 });
	});

	test('applies case-insensitive blocked host patterns to both directions', async () => {
		await addInstances(
			'blocked.example', 'sub.blocked.example', 'BLOCKED.example', 'notblocked.example',
			'blocked.example.invalid', 'wild-host.example', 'sub.wild-host.example',
			'node1.example', 'node12.example',
		);
		await addFollowings(
			['blocked.example', null],
			[null, 'sub.blocked.example'],
			['BLOCKED.example', 'BLOCKED.example'],
			['notblocked.example', 'notblocked.example'],
			[null, 'blocked.example.invalid'],
			['wild-host.example', null],
			[null, 'sub.wild-host.example'],
			['node1.example', 'node1.example'],
			['node12.example', 'node12.example'],
		);
		meta.blockedHosts = ['blocked.example', 'wild%.example', 'node_.example'];

		await expectTick({ pub: 2, sub: 3, pubsub: 2, pubActive: 2, subActive: 3 });
	});

	test('recomputes the same buckets after changes to blocked hosts and followings', async () => {
		await addInstances('first.example', 'second.example', 'third.example');
		await addFollowings(['first.example', null], ['second.example', 'second.example']);
		await expectTick({ pub: 2, sub: 1, pubsub: 1, pubActive: 2, subActive: 1 });

		meta.blockedHosts = ['second.example'];
		await expectTick({ pub: 1, sub: 0, pubsub: 0, pubActive: 1, subActive: 0 });

		await followings.delete({ followerHost: 'first.example' });
		await addFollowings(['third.example', 'first.example'], [null, 'third.example']);
		await expectTick({ pub: 1, sub: 2, pubsub: 1, pubActive: 1, subActive: 2 });

		meta.blockedHosts = [];
		await expectTick({ pub: 2, sub: 3, pubsub: 2, pubActive: 2, subActive: 3 });
	});
});
