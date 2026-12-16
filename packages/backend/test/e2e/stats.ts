/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import { api, post, signup } from '../utils.js';
import StatsEndpoint from '@/server/api/endpoints/stats.js';
import { loadConfig } from '@/config.js';
import { MiNoteReaction, miRepository, type MiRepository } from '@/models/_.js';
import { createPostgresDataSource } from '@/postgres.js';

describe('/api/stats', () => {
	test('returns the exact total as reactions are added and removed', async () => {
		const user = await signup({ username: 'statsuser' });
		const note = await post(user, { text: 'stats test' });

		const empty = await api('stats', {});
		expect(empty.status).toBe(200);
		expect(empty.body.reactionsCount).toBe(0);

		const added = await api('notes/reactions/create', { noteId: note.id, reaction: '👍' }, user);
		expect(added.status).toBe(204);
		const withReaction = await api('stats', {});
		expect(withReaction.status).toBe(200);
		expect(withReaction.body.reactionsCount).toBe(1);

		const removed = await api('notes/reactions/delete', { noteId: note.id }, user);
		expect(removed.status).toBe(204);
		const withoutReaction = await api('stats', {});
		expect(withoutReaction.status).toBe(200);
		expect(withoutReaction.body.reactionsCount).toBe(0);
	});

	test('uses the PostgreSQL estimate only beyond the exact-count boundary', async () => {
		const db = await createPostgresDataSource(loadConfig()).setOptions({ synchronize: false, dropSchema: false }).initialize();
		const runner = db.createQueryRunner('master');
		try {
			// Shadow the real reaction table on this connection with rows that need no note or user fixtures.
			await runner.query('CREATE TEMP TABLE note_reaction (id integer)');
			const instances = mockDeep<ConstructorParameters<typeof StatsEndpoint>[0]>();
			const notes = mockDeep<ConstructorParameters<typeof StatsEndpoint>[2]>();
			const users = mockDeep<ConstructorParameters<typeof StatsEndpoint>[3]>();
			instances.count.mockResolvedValue(0);
			notes.getChart.mockResolvedValue(mockDeep<Awaited<ReturnType<typeof notes.getChart>>>({
				local: { total: [0] }, remote: { total: [0] },
			}));
			users.getChart.mockResolvedValue(mockDeep<Awaited<ReturnType<typeof users.getChart>>>({
				local: { total: [0] }, remote: { total: [0] },
			}));
			const reactions = runner.manager.getRepository(MiNoteReaction).extend(miRepository as MiRepository<MiNoteReaction>);
			const endpoint = new StatsEndpoint(instances, reactions, notes, users);
			const execute = () => endpoint.exec({}, null, null);

			await runner.query('INSERT INTO pg_temp.note_reaction SELECT generate_series(1, 150000)');
			const [{ reltuples }] = await runner.query(
				'SELECT reltuples FROM pg_catalog.pg_class WHERE oid = CAST($1 AS pg_catalog.regclass)',
				['pg_temp.note_reaction'],
			);
			expect(reltuples).toBe(-1);
			const [{ 'QUERY PLAN': [{ Plan: plan }] }] = await runner.query('EXPLAIN (FORMAT JSON) SELECT 1 FROM pg_temp.note_reaction');
			expect(plan['Plan Rows']).toBeGreaterThan(100_001);
			const query = vi.spyOn(runner, 'query');
			await expect(execute()).resolves.toMatchObject({ reactionsCount: plan['Plan Rows'] });
			expect(query).toHaveBeenCalledTimes(2);
			expect(query).toHaveBeenNthCalledWith(1,
				expect.stringContaining('FROM (SELECT 1 FROM "note_reaction" LIMIT $1) AS visible_rows'),
				[100_001, '"note_reaction"']);
			expect(query).toHaveBeenNthCalledWith(2, 'EXPLAIN (FORMAT JSON) SELECT 1 FROM "note_reaction"');

			await runner.query('ANALYZE pg_temp.note_reaction');
			await runner.query('DELETE FROM pg_temp.note_reaction WHERE id > 120000');
			query.mockClear();
			await expect(execute()).resolves.toMatchObject({ reactionsCount: 150_000 });
			expect(query).toHaveBeenCalledTimes(1);

			await runner.query('DELETE FROM pg_temp.note_reaction WHERE id > 100000');
			await expect(execute()).resolves.toMatchObject({ reactionsCount: 100_000 });

			await runner.query('DELETE FROM pg_temp.note_reaction');
			await expect(execute()).resolves.toMatchObject({ reactionsCount: 0 });
		} finally {
			await runner.release();
			await db.destroy();
		}
	});
});
