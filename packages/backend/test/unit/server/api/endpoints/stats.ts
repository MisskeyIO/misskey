/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DataSource } from 'typeorm';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import type { QueryRunner } from 'typeorm';
import type { QueryResultCache } from 'typeorm/cache/QueryResultCache.js';
import StatsEndpoint, { meta } from '@/server/api/endpoints/stats.js';

vi.mock('@/core/chart/charts/notes.js', () => ({ default: class {} }));
vi.mock('@/core/chart/charts/users.js', () => ({ default: class {} }));

describe('stats reaction count', () => {
	const instances = mockDeep<ConstructorParameters<typeof StatsEndpoint>[0]>();
	const notesChart = mockDeep<ConstructorParameters<typeof StatsEndpoint>[2]>();
	const usersChart = mockDeep<ConstructorParameters<typeof StatsEndpoint>[3]>();
	const runner = mockDeep<QueryRunner>();
	const cache = mockDeep<QueryResultCache>();
	const db = new DataSource({ type: 'postgres', cache: { provider: () => cache } });
	const reactions = mockDeep<ConstructorParameters<typeof StatsEndpoint>[1]>({
		metadata: { schema: 'stats_test', tableName: 'note_reaction' },
	});
	Object.defineProperty(reactions, 'manager', { value: db.manager });
	const endpoint = new StatsEndpoint(instances, reactions, notesChart, usersChart);

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(db, 'createQueryRunner').mockReturnValue(runner);
		instances.count.mockResolvedValue(9);
		notesChart.getChart.mockResolvedValue(mockDeep<Awaited<ReturnType<typeof notesChart.getChart>>>({
			local: { total: [2] }, remote: { total: [3] },
		}));
		usersChart.getChart.mockResolvedValue(mockDeep<Awaited<ReturnType<typeof usersChart.getChart>>>({
			local: { total: [4] }, remote: { total: [5] },
		}));
	});

	test('uses a bounded query when a full reaction count would time out', async () => {
		reactions.count.mockRejectedValue(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
		runner.query.mockResolvedValueOnce([{ estimated: 4_000_000, counted: 100_001 }]);

		await expect(endpoint.exec({}, null, null)).resolves.toEqual({
			notesCount: 5,
			originalNotesCount: 2,
			usersCount: 9,
			originalUsersCount: 4,
			reactionsCount: 4_000_000,
			instances: 9,
			driveUsageLocal: 0,
			driveUsageRemote: 0,
		});
		expect(reactions.count).not.toHaveBeenCalled();
		expect(db.createQueryRunner).toHaveBeenCalledWith('slave');
		expect(runner.query).toHaveBeenCalledTimes(1);
		const [sql, parameters] = runner.query.mock.calls[0];
		expect(sql).toContain('FROM pg_catalog.pg_class AS relation');
		expect(sql).toContain('FROM (SELECT 1 FROM "stats_test"."note_reaction" LIMIT $1) AS visible_rows');
		expect(sql).toContain('FROM pg_catalog.pg_stats AS column_stats');
		expect(parameters).toEqual([100_001, '"stats_test"."note_reaction"']);
	});

	test.each([
		{ scenario: 'a new empty relation', estimated: null, counted: 0, total: 0 },
		{ scenario: 'a small table before ANALYZE', estimated: null, counted: 42, total: 42 },
		{ scenario: 'the exact-count boundary', estimated: null, counted: 100_000, total: 100_000 },
		{ scenario: 'one row above the boundary', estimated: 100_050.5, counted: 100_001, total: 100_051 },
		{ scenario: 'a catalog estimate below the observed count', estimated: 20, counted: 100_001, total: 100_001 },
	])('returns $total for $scenario', async ({ estimated, counted, total }) => {
		runner.query.mockResolvedValueOnce([{ estimated, counted }]);

		await expect(endpoint.exec({}, null, null)).resolves.toMatchObject({ reactionsCount: total });
		expect(runner.query).toHaveBeenCalledTimes(1);
	});

	test.each([
		{ estimated: 200_000, total: 200_000 },
		{ estimated: 90_000, total: 100_001 },
	])('uses the planner and the observed lower bound before ANALYZE ($total)', async ({ estimated, total }) => {
		vi.spyOn(db, 'defaultReplicationModeForReads').mockReturnValue('master');
		runner.query
			.mockResolvedValueOnce([{ estimated: null, counted: 100_001 }])
			.mockResolvedValueOnce([{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': estimated } }] }]);

		await expect(endpoint.exec({}, null, null)).resolves.toMatchObject({ reactionsCount: total });
		expect(db.createQueryRunner).toHaveBeenCalledExactlyOnceWith('master');
		expect(runner.query).toHaveBeenCalledTimes(2);
		expect(runner.query).toHaveBeenNthCalledWith(1,
			expect.stringContaining('FROM (SELECT 1 FROM "stats_test"."note_reaction" LIMIT $1) AS visible_rows'),
			[100_001, '"stats_test"."note_reaction"']);
		expect(runner.query).toHaveBeenNthCalledWith(2, 'EXPLAIN (FORMAT JSON) SELECT 1 FROM "stats_test"."note_reaction"');
		expect(runner.release).toHaveBeenCalledTimes(1);
	});

	test.each([
		{ counted: 42, total: 42, queries: 1 },
		{ counted: 100_001, total: 400_000, queries: 2 },
	])('caches the reaction total for an hour ($total)', async ({ counted, total, queries }) => {
		runner.query.mockResolvedValueOnce([{ estimated: null, counted }]);
		if (queries === 2) {
			runner.query.mockResolvedValueOnce([{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': total } }] }]);
		}

		await expect(endpoint.exec({}, null, null)).resolves.toMatchObject({ reactionsCount: total });
		expect(cache.storeInCache).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			duration: 3_600_000,
			result: JSON.stringify(total),
		}), undefined, runner);
		expect(instances.count).toHaveBeenCalledWith({ cache: 3_600_000 });
		expect(meta.cacheSec).toBe(60);

		const [stored] = cache.storeInCache.mock.calls[0];
		cache.getFromCache.mockResolvedValueOnce(stored);
		cache.isExpired.mockReturnValueOnce(false);
		await expect(endpoint.exec({}, null, null)).resolves.toMatchObject({ reactionsCount: total });
		expect(runner.query).toHaveBeenCalledTimes(queries);
		expect(cache.storeInCache).toHaveBeenCalledTimes(1);
	});

	test('replaces an expired count', async () => {
		const expired = { duration: 3_600_000, time: 0, result: '42' };
		cache.getFromCache.mockResolvedValueOnce(expired);
		cache.isExpired.mockReturnValueOnce(true);
		runner.query.mockResolvedValueOnce([{ counted: 0, estimated: null }]);

		await expect(endpoint.exec({}, null, null)).resolves.toMatchObject({ reactionsCount: 0 });
		expect(cache.storeInCache).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ result: '0' }), expired, runner);
	});

	test.each([1, 2])('propagates an error from query %i and releases its runner', async (query) => {
		const error = new Error('reaction query failed');
		if (query === 2) runner.query.mockResolvedValueOnce([{ estimated: null, counted: 100_001 }]);
		runner.query.mockRejectedValueOnce(error);

		await expect(endpoint.exec({}, null, null)).rejects.toBe(error);
		expect(runner.query).toHaveBeenCalledTimes(query);
		expect(cache.storeInCache).not.toHaveBeenCalled();
		expect(runner.release).toHaveBeenCalledTimes(1);
	});
});
