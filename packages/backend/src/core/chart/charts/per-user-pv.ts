/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable, Inject } from '@nestjs/common';
import { DataSource } from 'typeorm';
import * as Redis from 'ioredis';
import type { MiUser } from '@/models/User.js';
import { addTime, dateUTC, subtractTime } from '@/misc/prelude/time.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { acquireChartInsertLock } from '@/misc/distributed-lock.js';
import Chart from '../core.js';
import { ChartLoggerService } from '../ChartLoggerService.js';
import { name, schema } from './entities/per-user-pv.js';
import type { KVs } from '../core.js';

/**
 * ユーザーごとのプロフィール被閲覧数に関するチャート
 */
@Injectable()
export default class PerUserPvChart extends Chart<typeof schema> { // eslint-disable-line import/no-default-export
	private pendingExclusions?: Promise<string[] | null>;

	constructor(
		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		private chartLoggerService: ChartLoggerService,
	) {
		super(db, (k) => acquireChartInsertLock(redisClient, k), chartLoggerService.logger, name, schema, true);
	}

	protected async tickMajor(): Promise<Partial<KVs<typeof schema>>> {
		return {};
	}

	protected async tickMinor(): Promise<Partial<KVs<typeof schema>>> {
		return {};
	}

	@bindThis
	public async commitByUser(user: { id: MiUser['id'] }, key: string): Promise<void> {
		await this.commit({
			'upv.user': [key],
			'pv.user': 1,
		}, user.id);
	}

	@bindThis
	public async commitByVisitor(user: { id: MiUser['id'] }, key: string): Promise<void> {
		await this.commit({
			'upv.visitor': [key],
			'pv.visitor': 1,
		}, user.id);
	}

	@bindThis
	public async getUsersRanking(span: 'hour' | 'day', order: 'ASC' | 'DESC', amount: number, cursor: Date | null, limit = 0, offset = 0): Promise<{ userId: string; count: number; }[]> {
		return await this.createUsersRankingQuery(span, amount, cursor)
			.orderBy('"count"', order)
			.offset(offset)
			.limit(limit)
			.getRawMany<{ userId: string, count: number }>();
	}

	// Keep a single in-flight read even after the deadline. A stalled Redis socket
	// must not accumulate a new pending command for each Explore request.
	private readExclusions(): Promise<string[] | null> {
		if (this.pendingExclusions) return this.pendingExclusions;

		const timeout = Promise.withResolvers<null>();
		const deadline = setTimeout(() => timeout.resolve(null), 1000);
		const read = this.redisClient.zrangebyscore('explore:pvExclusions', `(${Date.now()}`, '+inf')
			.catch(() => null)
			.finally(() => {
				this.pendingExclusions = undefined;
			});
		this.pendingExclusions = Promise.race([read, timeout.promise]).then(ids => {
			clearTimeout(deadline);
			if (ids === null) this.chartLoggerService.logger.warn('Unable to verify Explore PV exclusions. Hiding popular users for this request.');
			return ids;
		});
		return this.pendingExclusions;
	}

	@bindThis
	public async getExploreRankingQuery() {
		const query = this.createUsersRankingQuery('hour', 12, null);
		const excludedUserIds = await this.readExclusions();
		if (excludedUserIds === null) return query.andWhere('1 = 0');
		if (excludedUserIds.length > 0) {
			query.andWhere('"group" <> ALL(CAST(:excludedUserIds AS varchar[]))', { excludedUserIds });
		}
		return query;
	}

	private createUsersRankingQuery(span: 'hour' | 'day', amount: number, cursor: Date | null) {
		const next = cursor ? addTime(cursor, 1, span) : null;
		const end = next ? Chart.parseDate(subtractTime(next, 1)) : Chart.getCurrentDate();
		const [year, month, day, hour] = next ? Chart.parseDate(next) : end;
		const lt = dateUTC(end);
		const gt = subtractTime(dateUTC([year, month, day, span === 'day' ? 0 : hour]), amount - 1, span);

		const repository = span === 'hour' ? this.repositoryForHour : this.repositoryForDay;

		return repository.createQueryBuilder()
			.select('"group" as "userId", sum("___upv_user" + "___upv_visitor") as "count"')
			.where('date BETWEEN :gt AND :lt', { gt: Chart.dateToTimestamp(gt), lt: Chart.dateToTimestamp(lt) })
			.groupBy('"userId"');
	}
}
