/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { InstancesRepository, NoteReactionsRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import NotesChart from '@/core/chart/charts/notes.js';
import UsersChart from '@/core/chart/charts/users.js';
import type { QueryRunner } from 'typeorm';

const maxExactReactionCount = 100_000;
const reactionCountCacheDuration = 3_600_000;

export const meta = {
	requireCredential: false,
	allowGet: true,
	cacheSec: 60,

	tags: ['meta'],

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			notesCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			originalNotesCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			usersCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			originalUsersCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			reactionsCount: {
				type: 'number',
				optional: false, nullable: false,
				description: 'Total number of current local and remote reactions. On large instances this can be a PostgreSQL estimate.',
			},
			instances: {
				type: 'number',
				optional: false, nullable: false,
			},
			driveUsageLocal: {
				type: 'number',
				optional: false, nullable: false,
			},
			driveUsageRemote: {
				type: 'number',
				optional: false, nullable: false,
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		private notesChart: NotesChart,
		private usersChart: UsersChart,
	) {
		super(meta, paramDef, async () => {
			const notesChart = await this.notesChart.getChart('hour', 1, null);
			const notesCount = notesChart.local.total[0] + notesChart.remote.total[0];
			const originalNotesCount = notesChart.local.total[0];

			const usersChart = await this.usersChart.getChart('hour', 1, null);
			const usersCount = usersChart.local.total[0] + usersChart.remote.total[0];
			const originalUsersCount = usersChart.local.total[0];

			const [
				reactionsCount,
				instances,
			] = await Promise.all([
				this.countReactions(),
				this.instancesRepository.count({ cache: 3600000 }),
			]);

			return {
				notesCount,
				originalNotesCount,
				usersCount,
				originalUsersCount,
				reactionsCount,
				instances,
				driveUsageLocal: 0,
				driveUsageRemote: 0,
			};
		});
	}

	private async countReactions(): Promise<number> {
		const { manager, metadata } = this.noteReactionsRepository;
		const reactionTable = (metadata.schema ? [metadata.schema, metadata.tableName] : [metadata.tableName])
			.map(name => `"${name.replaceAll('"', '""')}"`).join('.');
		const dataSource = manager.dataSource;
		const runner = manager.queryRunner ?? dataSource.createQueryRunner(dataSource.defaultReplicationModeForReads());
		const cache = dataSource.queryResultCache;
		const cacheOptions = { query: `stats:reactionsCount:${reactionTable}`, duration: reactionCountCacheDuration };
		try {
			const saved = await cache?.getFromCache(cacheOptions, runner);
			if (saved && !cache?.isExpired(saved)) return JSON.parse(saved.result);

			const count = await this.queryReactionCount(runner, reactionTable);
			await cache?.storeInCache({
				...cacheOptions,
				time: Date.now(),
				result: JSON.stringify(count),
			}, saved, runner);
			return count;
		} finally {
			if (!manager.queryRunner) await runner.release();
		}
	}

	private async queryReactionCount(runner: QueryRunner, reactionTable: string): Promise<number> {
		// VACUUM can populate reltuples before ANALYZE. Column statistics remain available on read replicas.
		// The extra visible row distinguishes a small table from a stale estimate.
		const [result]: { counted: number, estimated: number | null }[] = await runner.query(`
			SELECT probe.counted, CASE WHEN probe.counted = $1 THEN (
				SELECT relation.reltuples
				FROM pg_catalog.pg_class AS relation
				JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
				WHERE relation.oid = CAST($2 AS pg_catalog.regclass)
					AND relation.reltuples > 0
					AND EXISTS (
						SELECT 1 FROM pg_catalog.pg_stats AS column_stats
						WHERE column_stats.schemaname = namespace.nspname
							AND column_stats.tablename = relation.relname
					)
			) END AS estimated
			FROM (
				SELECT COUNT(*)::integer AS counted
				FROM (SELECT 1 FROM ${reactionTable} LIMIT $1) AS visible_rows
			) AS probe
		`, [maxExactReactionCount + 1, reactionTable]);
		if (result.counted <= maxExactReactionCount) return result.counted;
		if (result.estimated !== null) return Math.max(result.counted, Math.round(result.estimated));

		const [plan]: { 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }[] = await runner.query(
			`EXPLAIN (FORMAT JSON) SELECT 1 FROM ${reactionTable}`,
		);
		const estimated = plan['QUERY PLAN'][0].Plan['Plan Rows'];
		if (!Number.isFinite(estimated)) throw new Error('Invalid PostgreSQL row estimate for note_reaction');
		return Math.max(result.counted, estimated);
	}
}
