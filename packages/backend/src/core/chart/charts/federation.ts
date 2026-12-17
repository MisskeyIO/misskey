/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable, Inject } from '@nestjs/common';
import { DataSource } from 'typeorm';
import * as Redis from 'ioredis';
import type { FollowingsRepository, InstancesRepository, MiMeta } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { acquireChartInsertLock } from '@/misc/distributed-lock.js';
import Chart from '../core.js';
import { ChartLoggerService } from '../ChartLoggerService.js';
import { name, schema } from './entities/federation.js';
import type { KVs } from '../core.js';

/**
 * フェデレーションに関するチャート
 */
@Injectable()
export default class FederationChart extends Chart<typeof schema> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		private chartLoggerService: ChartLoggerService,
	) {
		super(db, (k) => acquireChartInsertLock(redisClient, k), chartLoggerService.logger, name, schema);
	}

	protected async tickMajor(): Promise<Partial<KVs<typeof schema>>> {
		return {
		};
	}

	protected async tickMinor(): Promise<Partial<KVs<typeof schema>>> {
		// ホストのインデックスを使い、同じホストのフォロー行を飛ばして次のホストを取得する。
		const distinctHosts = (property: 'followeeHost' | 'followerHost', cte: 'sub_hosts' | 'pub_hosts') => {
			const column = `following.${property}`;
			const host = this.followingsRepository.createQueryBuilder('following')
				.select(column, 'host')
				.orderBy(column, 'ASC')
				.limit(1);
			const first = host.clone().where(`${column} IS NOT NULL`);
			const next = host.where(`${column} > previous_host.host`);
			return `
				(${first.getQuery()})
				UNION ALL
				SELECT next_host.host FROM ${cte} AS previous_host
				CROSS JOIN LATERAL (${next.getQuery()}) AS next_host
			`;
		};

		const [counts] = await this.db.createQueryBuilder()
			.addCommonTableExpression(distinctHosts('followeeHost', 'sub_hosts'), 'sub_hosts', { recursive: true })
			.addCommonTableExpression(distinctHosts('followerHost', 'pub_hosts'), 'pub_hosts', { recursive: true })
			.addCommonTableExpression(`
				SELECT host, sub_hosts.host IS NOT NULL AS is_sub, pub_hosts.host IS NOT NULL AS is_pub
				FROM sub_hosts FULL JOIN pub_hosts USING (host)
			`, 'hosts')
			.select('COUNT(*) FILTER (WHERE hosts.is_sub)', 'sub')
			.addSelect('COUNT(*) FILTER (WHERE hosts.is_pub)', 'pub')
			.addSelect('COUNT(*) FILTER (WHERE hosts.is_sub AND hosts.is_pub)', 'pubsub')
			.addSelect('COUNT(*) FILTER (WHERE hosts.is_sub AND instance.isNotResponding = false)', 'subActive')
			.addSelect('COUNT(*) FILTER (WHERE hosts.is_pub AND instance.isNotResponding = false)', 'pubActive')
			.from('hosts', 'hosts')
			.leftJoin(this.instancesRepository.metadata.targetName, 'instance', 'instance.host = hosts.host')
			.where('hosts.host NOT ILIKE ALL(CAST(:blocked AS text[]))', {
				blocked: this.meta.blockedHosts.flatMap(x => [x, `%.${x}`]),
			})
			.andWhere('(instance.host IS NULL OR instance.suspensionState = :notSuspended)', { notSuspended: 'none' })
			.getRawMany<Record<'sub' | 'pub' | 'pubsub' | 'subActive' | 'pubActive', string>>();

		return {
			'sub': parseInt(counts.sub, 10),
			'pub': parseInt(counts.pub, 10),
			'pubsub': parseInt(counts.pubsub, 10),
			'subActive': parseInt(counts.subActive, 10),
			'pubActive': parseInt(counts.pubActive, 10),
		};
	}

	@bindThis
	public async deliverd(host: string, succeeded: boolean): Promise<void> {
		await this.commit(succeeded ? {
			'deliveredInstances': [host],
		} : {
			'stalled': [host],
		});
	}

	@bindThis
	public async inbox(host: string): Promise<void> {
		await this.commit({
			'inboxInstances': [host],
		});
	}
}
