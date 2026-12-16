/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import * as Redis from 'ioredis';
import { loadWebPush } from '@/misc/lazy-runtime-libraries.js';
import { DI } from '@/di-symbols.js';
import { LoggerService } from '@/core/LoggerService.js';
import type Logger from '@/logger.js';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/json-schema.js';
import { getNoteSummary } from '@/misc/get-note-summary.js';
import type { MiMeta, MiSwSubscription, SwSubscriptionsRepository } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { RedisKVCache } from '@/misc/cache.js';

// Defined also packages/sw/types.ts#L13
type PushNotificationsTypes = {
	'notification': Packed<'Notification'>;
	'unreadAntennaNote': {
		antenna: { id: string, name: string };
		note: Packed<'Note'>;
	};
	'readAllNotifications': undefined;
	newChatMessage: Packed<'ChatMessage'>;
};

// Reduce length because push message servers have character limits
function truncateBody<T extends keyof PushNotificationsTypes>(type: T, body: PushNotificationsTypes[T]): PushNotificationsTypes[T] {
	if (typeof body !== 'object') return body;

	return {
		...body,
		...(('note' in body && body.note) ? {
			note: {
				...body.note,
				// textをgetNoteSummaryしたものに置き換える
				text: getNoteSummary(('type' in body && body.type === 'renote') ? body.note.renote as Packed<'Note'> : body.note),

				cw: undefined,
				reply: undefined,
				renote: undefined,
				user: type === 'notification' ? undefined as any : body.note.user,
			},
		} : {}),
	};
}

@Injectable()
export class PushNotificationService implements OnApplicationShutdown {
	private logger: Logger;
	private subscriptionsCache: RedisKVCache<MiSwSubscription[]>;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.swSubscriptionsRepository)
		private swSubscriptionsRepository: SwSubscriptionsRepository,

		loggerService: LoggerService,
	) {
		this.logger = loggerService.getLogger('web-push');
		this.subscriptionsCache = new RedisKVCache<MiSwSubscription[]>(this.redisClient, 'userSwSubscriptions', {
			lifetime: 1000 * 60 * 60 * 1, // 1h
			memoryCacheLifetime: 1000 * 60 * 3, // 3m
			fetcher: (key) => this.swSubscriptionsRepository.findBy({ userId: key }),
			toRedisConverter: (value) => JSON.stringify(value),
			fromRedisConverter: (value) => JSON.parse(value),
		});
	}

	@bindThis
	public async pushNotification<T extends keyof PushNotificationsTypes>(
		userId: string,
		type: T,
		body: PushNotificationsTypes[T],
		canSend?: () => Promise<boolean>,
	) {
		const { enableServiceWorker, swPublicKey, swPrivateKey } = this.meta;
		if (!enableServiceWorker || swPublicKey == null || swPrivateKey == null) return;

		try {
			const push = await loadWebPush();

			// アプリケーションの連絡先と、サーバーサイドの鍵ペアの情報を登録
			push.setVapidDetails(this.config.url, swPublicKey, swPrivateKey);

			const subscriptions = await this.subscriptionsCache.fetch(userId);
			// The notification may have been removed while loading subscriptions.
			if (subscriptions.length > 0 && canSend && !await canSend()) return;

			await Promise.all(subscriptions.map(async subscription => {
				if ([
					'readAllNotifications',
				].includes(type) && !subscription.sendReadMessage) return;

				const pushSubscription = {
					endpoint: subscription.endpoint,
					keys: {
						auth: subscription.auth,
						p256dh: subscription.publickey,
					},
				};

				try {
					await push.sendNotification(pushSubscription, JSON.stringify({
						type,
						body: (type === 'notification' || type === 'unreadAntennaNote') ? truncateBody(type, body) : body,
						userId,
						dateTime: Date.now(),
					}), {
						proxy: this.config.proxy,
					});
				} catch (err) {
					if ((err as { statusCode?: number } | null)?.statusCode !== 410) {
						this.logger.error('Failed to send Web Push notification', { message: err instanceof Error ? err.message : String(err) });
						return;
					}

					await this.swSubscriptionsRepository.delete({
						userId,
						endpoint: subscription.endpoint,
						auth: subscription.auth,
						publickey: subscription.publickey,
					});
					await this.subscriptionsCache.refresh(userId);
				}
			}));
		} catch (err) {
			this.logger.error('Failed to process Web Push notification', { error: err });
		}
	}

	@bindThis
	public refreshCache(userId: string): void {
		this.subscriptionsCache.refresh(userId);
	}

	@bindThis
	public dispose(): void {
		this.subscriptionsCache.dispose();
	}

	@bindThis
	public onApplicationShutdown(signal?: string | undefined): void {
		this.dispose();
	}
}
