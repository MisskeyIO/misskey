/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DataSource } from 'typeorm';
import { expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { QueryService } from '@/core/QueryService.js';
import PerUserPvChart from '@/core/chart/charts/per-user-pv.js';
import { entity } from '@/core/chart/charts/entities/per-user-pv.js';
import { MiBlocking } from '@/models/Blocking.js';
import { MiDriveFile } from '@/models/DriveFile.js';
import { MiDriveFolder } from '@/models/DriveFolder.js';
import { MiMuting } from '@/models/Muting.js';
import { MiUser, type MiLocalUser } from '@/models/User.js';
import { miRepository, type MiRepository } from '@/models/_.js';
import UsersEndpoint from '@/server/api/endpoints/users.js';
import type { QueryRunner } from 'typeorm';

class ChartDataSource extends DataSource {
	public override async buildMetadatas() {
		await super.buildMetadatas();
	}
}

async function setup() {
	const db = new ChartDataSource({
		type: 'postgres',
		entities: [entity.hour, entity.day, MiBlocking, MiDriveFile, MiDriveFolder, MiMuting, MiUser],
	});
	await db.buildMetadatas();
	const runner = mock<QueryRunner>({ broadcaster: mock<QueryRunner['broadcaster']>() });
	runner.query.mockResolvedValue({ records: [] });
	vi.spyOn(db, 'createQueryRunner').mockReturnValue(runner);

	const redis = mock<ConstructorParameters<typeof PerUserPvChart>[1]>();
	redis.zrangebyscore.mockResolvedValue([]);
	const logger = mock<ConstructorParameters<typeof PerUserPvChart>[2]['logger']>();
	const chart = new PerUserPvChart(db, redis, mock<ConstructorParameters<typeof PerUserPvChart>[2]>({ logger }));
	const usersRepository = db.getRepository(MiUser).extend(miRepository as MiRepository<MiUser>);
	const queryService = new QueryService(
		mock(),
		mock(),
		mock(),
		db.getRepository(MiBlocking).extend(miRepository as MiRepository<MiBlocking>),
		mock(),
		db.getRepository(MiMuting).extend(miRepository as MiRepository<MiMuting>),
		mock(),
		mock(),
		mock(),
	);
	const userEntityService = mock<ConstructorParameters<typeof UsersEndpoint>[2]>();
	userEntityService.packMany.mockResolvedValue([]);
	const endpoint = new UsersEndpoint(usersRepository, chart, userEntityService, queryService);
	return { endpoint, chart, redis, runner, logger, userEntityService };
}

test.each([
	{ span: 'hour', amount: 12, from: '2026-12-31T13:00:00Z' },
	{ span: 'day', amount: 7, from: '2026-12-26T00:00:00Z' },
] as const)('preserves the $span ranking window across a year boundary', async ({ span, amount, from }) => {
	const { chart, runner } = await setup();
	const cursor = new Date(span === 'hour' ? '2026-12-31T23:00:00Z' : '2026-12-31T00:00:00Z');
	await chart.getUsersRanking(span, 'ASC', amount, cursor);
	const [, parameters] = runner.query.mock.calls[0];
	expect(parameters).toEqual([Date.parse(from) / 1000, Date.parse('2026-12-31T23:59:59Z') / 1000]);
});

test('binds active exclusions and Explore filters before applying pagination once', async () => {
	const now = Date.UTC(2026, 0, 1);
	vi.spyOn(Date, 'now').mockReturnValue(now);
	const { endpoint, redis, runner } = await setup();
	const excluded = ['user-1', 'user-2'];
	const viewer = mock<MiLocalUser>({ id: 'viewer-1' });
	redis.zrangebyscore.mockResolvedValue(excluded);

	await endpoint.exec({ sort: '+pv', state: 'alive', origin: 'local', limit: 2, offset: 1 }, viewer, null);

	expect(redis.zrangebyscore).toHaveBeenCalledExactlyOnceWith('explore:pvExclusions', `(${now}`, '+inf');
	expect(runner.query).toHaveBeenCalledTimes(1);
	const [sql, parameters] = runner.query.mock.calls[0];
	expect(sql).toMatch(/INNER JOIN \(SELECT "group" as "userId", sum\("___upv_user" \+ "___upv_visitor"\) as "count".*BETWEEN \$1 AND \$2 AND "group" <> ALL\(CAST\(\$3 AS varchar\[\]\)\) GROUP BY "userId"\) "pv_ranking" ON pv_ranking\."userId" = "user"\."id"/);
	expect(sql).toContain('WHERE "user"."isExplorable" = TRUE AND "user"."isSuspended" = FALSE AND "user"."updatedAt" > $4 AND "user"."host" IS NULL');
	expect(sql).toContain('"muting"."muterId" = $5');
	expect(sql).toContain('"blocking"."blockerId" = $6');
	expect(sql).toContain('"blocking"."blockeeId" = $7');
	expect(sql).toMatch(/ORDER BY pv_ranking\.count DESC, "user"\."id" ASC LIMIT 2 OFFSET 1$/);
	expect(sql.match(/\b(?:LIMIT|OFFSET)\b/g)).toEqual(['LIMIT', 'OFFSET']);
	expect(parameters).toEqual([
		expect.any(Number),
		expect.any(Number),
		excluded,
		new Date(now - 5 * 24 * 60 * 60 * 1000),
		viewer.id, viewer.id, viewer.id,
	]);
});

test('keeps an empty ascending PV ranking empty without reading Explore exclusions', async () => {
	const { endpoint, chart, redis, runner } = await setup();
	const ranking = vi.spyOn(chart, 'getUsersRanking').mockResolvedValue([]);
	await expect(endpoint.exec({ sort: '-pv', limit: 2, offset: 1 }, null, null)).resolves.toEqual([]);
	expect(ranking).toHaveBeenCalledExactlyOnceWith('hour', 'ASC', 12, null, 2, 1);
	expect(redis.zrangebyscore).not.toHaveBeenCalled();
	expect(runner.query.mock.calls[0][0]).toContain('1 = 0');
});

test('restores ascending PV order when the user lookup returns a different order', async () => {
	const { endpoint, chart, redis, runner, userEntityService } = await setup();
	vi.spyOn(chart, 'getUsersRanking').mockResolvedValue([
		{ userId: 'user-1', count: 1 },
		{ userId: 'user-2', count: 5 },
	]);
	runner.query.mockResolvedValue({ records: [{ user_id: 'user-2' }, { user_id: 'user-1' }] });
	await endpoint.exec({ sort: '-pv', limit: 2 }, null, null);
	const [users] = userEntityService.packMany.mock.calls[0];
	expect(users).toMatchObject([{ id: 'user-1' }, { id: 'user-2' }]);
	expect(redis.zrangebyscore).not.toHaveBeenCalled();
});

test('ranks without an exclusion predicate when Redis returns no active exclusions', async () => {
	const { endpoint, redis, runner } = await setup();

	await endpoint.exec({ sort: '+pv', limit: 2 }, null, null);

	expect(redis.zrangebyscore).toHaveBeenCalledTimes(1);
	expect(runner.query).toHaveBeenCalledTimes(1);
	const [sql, parameters] = runner.query.mock.calls[0];
	expect(sql).not.toContain('ALL(');
	expect(parameters).toHaveLength(2);
});

test('returns no popular accounts if exclusions cannot be checked, then retries on the next read', async () => {
	const { endpoint, redis, runner, logger } = await setup();
	redis.zrangebyscore.mockRejectedValueOnce(new Error('unavailable'));
	await expect(endpoint.exec({ sort: '+pv' }, null, null)).resolves.toEqual([]);
	expect(runner.query.mock.calls[0][0]).toContain('1 = 0');
	expect(logger.warn).toHaveBeenCalledOnce();
	await endpoint.exec({ sort: '+pv' }, null, null);
	expect(runner.query.mock.calls[1][0]).not.toContain('1 = 0');
	expect(redis.zrangebyscore).toHaveBeenCalledTimes(2);
});

test('bounds late exclusions to one pending Redis read and recovers after it settles', async () => {
	const { endpoint, redis, runner, logger } = await setup();
	const pending = Promise.withResolvers<string[]>();
	redis.zrangebyscore.mockReturnValueOnce(pending.promise);
	vi.useFakeTimers();
	try {
		const first = endpoint.exec({ sort: '+pv' }, null, null);
		const second = endpoint.exec({ sort: '+pv' }, null, null);
		await vi.advanceTimersByTimeAsync(1000);
		expect(redis.zrangebyscore).toHaveBeenCalledOnce();
		await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
		await endpoint.exec({ sort: '+pv' }, null, null);
		expect(redis.zrangebyscore).toHaveBeenCalledOnce();
		expect(logger.warn).toHaveBeenCalledOnce();
		expect(runner.query.mock.calls).toHaveLength(3);
		for (const [sql] of runner.query.mock.calls) expect(sql).toContain('1 = 0');

		pending.resolve([]);
		await vi.advanceTimersByTimeAsync(0);
		redis.zrangebyscore.mockResolvedValueOnce(['user-1']);
		await endpoint.exec({ sort: '+pv' }, null, null);
		expect(redis.zrangebyscore).toHaveBeenCalledTimes(2);
		expect(runner.query.mock.calls[3][1]).toContainEqual(['user-1']);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		pending.resolve([]);
		vi.useRealTimers();
	}
});

test.each(['-pv', '+follower'] as const)('leaves Redis exclusions out of the %s sort', async (sort) => {
	const { endpoint, redis, runner } = await setup();
	redis.zrangebyscore.mockResolvedValue(['user-1']);

	await endpoint.exec({ sort, limit: 2, offset: 1 }, null, null);

	expect(redis.zrangebyscore).not.toHaveBeenCalled();
	if (sort === '-pv') {
		expect(runner.query).toHaveBeenCalledTimes(2);
		const [[rankingSql, rankingParameters], [usersSql]] = runner.query.mock.calls;
		expect(rankingSql).toContain('ORDER BY "count" ASC LIMIT 2 OFFSET 1');
		expect(rankingParameters).toHaveLength(2);
		expect(usersSql).toContain('AND 1 = 0 LIMIT 2 OFFSET 1');
	} else {
		expect(runner.query).toHaveBeenCalledTimes(1);
		const [sql] = runner.query.mock.calls[0];
		expect(sql).toContain('ORDER BY "user"."followersCount" DESC LIMIT 2 OFFSET 1');
	}
});
