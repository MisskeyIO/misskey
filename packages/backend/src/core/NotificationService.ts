/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout } from 'node:timers/promises';
import * as Redis from 'ioredis';
import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { In } from 'typeorm';
import { ReplyError } from 'ioredis';
import { DI } from '@/di-symbols.js';
import type { UsersRepository } from '@/models/_.js';
import type { MiUser } from '@/models/User.js';
import type { MiNotification } from '@/models/Notification.js';
import { bindThis } from '@/decorators.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { PushNotificationService } from '@/core/PushNotificationService.js';
import { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import { IdService } from '@/core/IdService.js';
import { CacheService } from '@/core/CacheService.js';
import type { Config } from '@/config.js';
import { UserListService } from '@/core/UserListService.js';
import { FilterUnionByProperty, groupedNotificationTypes, obsoleteNotificationTypes } from '@/types.js';
import { appendFollowNotification, followDispatchWindowMs, readFollowForDispatch } from '@/misc/follow-notification.js';
import type { PendingFollow } from '@/misc/follow-notification.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import Logger from '@/logger.js';

const logger = new Logger('notification');

/**
 * Redis Stream ID (`<ms>-<seq>`) を数値として比較する。
 * 文字列比較だと桁数の異なるシーケンス (例: `1-9` と `1-10`) の大小が逆転する。
 */
export function compareRedisStreamIds(a: string, b: string): number {
	const [aTime, aSeq = '0'] = a.split('-');
	const [bTime, bSeq = '0'] = b.split('-');
	const timeDiff = BigInt(aTime) - BigInt(bTime);
	if (timeDiff !== 0n) return timeDiff < 0n ? -1 : 1;
	const seqDiff = BigInt(aSeq) - BigInt(bSeq);
	if (seqDiff !== 0n) return seqDiff < 0n ? -1 : 1;
	return 0;
}

@Injectable()
export class NotificationService implements OnApplicationShutdown {
	#shutdownController = new AbortController();
	private followReader?: Redis.Redis;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private notificationEntityService: NotificationEntityService,
		private idService: IdService,
		private globalEventService: GlobalEventService,
		private pushNotificationService: PushNotificationService,
		private cacheService: CacheService,
		private userListService: UserListService,
	) {
	}

	@bindThis
	public async readAllNotification(
		userId: MiUser['id'],
		force = false,
	) {
		const latestReadNotificationId = await this.redisClient.get(`latestReadNotification:${userId}`);

		const latestNotificationIdsRes = await this.redisClient.xrevrange(
			`notificationTimeline:${userId}`,
			'+',
			'-',
			'COUNT', 1);
		const latestNotificationId = latestNotificationIdsRes[0]?.[0];

		if (latestNotificationId == null) return;

		const hasNewerNotification = latestReadNotificationId == null || compareRedisStreamIds(latestReadNotificationId, latestNotificationId) < 0;

		if (hasNewerNotification) {
			await this.redisClient.set(`latestReadNotification:${userId}`, latestNotificationId);
		}

		if (force || hasNewerNotification) {
			this.postReadAllNotifications(userId);
		}
	}

	@bindThis
	private postReadAllNotifications(userId: MiUser['id']) {
		this.globalEventService.publishMainStream(userId, 'readAllNotifications');
		this.pushNotificationService.pushNotification(userId, 'readAllNotifications', undefined);
	}

	@bindThis
	public createNotification<T extends MiNotification['type']>(
		notifieeId: MiUser['id'],
		type: T,
		data: Omit<FilterUnionByProperty<MiNotification, 'type', T>, 'type' | 'id' | 'createdAt' | 'notifierId'>,
		notifierId?: MiUser['id'] | null,
	) {
		trackPromise(
			this.#createNotificationInternal(notifieeId, type, data, notifierId)
				.catch(() => logger.warn('Failed to create a notification.')),
		);
	}

	@bindThis
	public createNotificationAsync<T extends MiNotification['type']>(
		notifieeId: MiUser['id'],
		type: T,
		data: Omit<FilterUnionByProperty<MiNotification, 'type', T>, 'type' | 'id' | 'createdAt' | 'notifierId'>,
		notifierId?: MiUser['id'] | null,
	): Promise<MiNotification | null> {
		return this.#createNotificationInternal(notifieeId, type, data, notifierId);
	}

	async #createNotificationInternal<T extends MiNotification['type']>(
		notifieeId: MiUser['id'],
		type: T,
		data: Omit<FilterUnionByProperty<MiNotification, 'type', T>, 'type' | 'id' | 'createdAt' | 'notifierId'>,
		notifierId?: MiUser['id'] | null,
	): Promise<MiNotification | null> {
		// Keep the follow time stable across cache waits and stream ID retries.
		const followStartedAt = type === 'follow' && notifierId ? new Date() : null;
		const profile = await this.cacheService.userProfileCache.fetch(notifieeId);

		// 古いMisskeyバージョンのキャッシュが残っている可能性がある
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		const recieveConfig = (profile.notificationRecieveConfig ?? {})[type];
		if (recieveConfig?.type === 'never') {
			return null;
		}

		if (notifierId) {
			if (notifieeId === notifierId) {
				return null;
			}

			const mutings = await this.cacheService.userMutingsCache.fetch(notifieeId);
			if (mutings.has(notifierId)) {
				return null;
			}

			if (recieveConfig?.type === 'following') {
				const isFollowing = await this.cacheService.userFollowingsCache.fetch(notifieeId).then(followings => Object.hasOwn(followings, notifierId));
				if (!isFollowing) {
					return null;
				}
			} else if (recieveConfig?.type === 'follower') {
				const isFollower = await this.cacheService.userFollowingsCache.fetch(notifierId).then(followings => Object.hasOwn(followings, notifieeId));
				if (!isFollower) {
					return null;
				}
			} else if (recieveConfig?.type === 'mutualFollow') {
				const [isFollowing, isFollower] = await Promise.all([
					this.cacheService.userFollowingsCache.fetch(notifieeId).then(followings => Object.hasOwn(followings, notifierId)),
					this.cacheService.userFollowingsCache.fetch(notifierId).then(followings => Object.hasOwn(followings, notifieeId)),
				]);
				if (!(isFollowing && isFollower)) {
					return null;
				}
			} else if (recieveConfig?.type === 'followingOrFollower') {
				const [isFollowing, isFollower] = await Promise.all([
					this.cacheService.userFollowingsCache.fetch(notifieeId).then(followings => Object.hasOwn(followings, notifierId)),
					this.cacheService.userFollowingsCache.fetch(notifierId).then(followings => Object.hasOwn(followings, notifieeId)),
				]);
				if (!isFollowing && !isFollower) {
					return null;
				}
			} else if (recieveConfig?.type === 'list') {
				const isMember = await this.userListService.membersCache.fetch(recieveConfig.userListId).then(members => members.has(notifierId));
				if (!isMember) {
					return null;
				}
			}
		}

		const createdAt = followStartedAt ?? new Date();
		let notification: FilterUnionByProperty<MiNotification, 'type', T>;
		let redisId: string;
		let follow: PendingFollow | undefined;
		let retriedWrite = false;

		do {
			notification = {
				id: this.idService.gen(),
				createdAt,
				type: type,
				...(notifierId ? {
					notifierId,
				} : {}),
				...data,
			} as unknown as FilterUnionByProperty<MiNotification, 'type', T>;

			try {
				const data = JSON.stringify(notification);
				const streamId = this.toXListId(notification.id);
				if (followStartedAt && notifierId) {
					follow = { recipient: notifieeId, sender: notifierId, createdAt: createdAt.getTime(), streamId, data };
					const id = await appendFollowNotification(this.redisClient, follow, this.config.perUserNotificationsMaxCount);
					if (id == null) return null;
					redisId = id;
				} else {
					redisId = (await this.redisClient.xadd(
						`notificationTimeline:${notifieeId}`,
						'MAXLEN', '~', this.config.perUserNotificationsMaxCount.toString(),
						streamId, 'data', data))!;
				}
			} catch (e) {
				if (!(e instanceof Error && e instanceof ReplyError)) throw e;
				if (e.message.includes('The ID specified in XADD is equal or smaller')) continue;
				// Retry only explicit temporary refusals. A transport timeout may
				// have happened after XADD, in which case retrying could duplicate it.
				if (retriedWrite || !/^(?:TRYAGAIN|LOADING|BUSY|READONLY|CLUSTERDOWN|MASTERDOWN|NOREPLICAS)\b/.test(e.message)) throw e;
				retriedWrite = true;
				await setTimeout(50, undefined, { signal: this.#shutdownController.signal });
				continue;
			}

			break;
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		} while (true);

		const packed = await this.notificationEntityService.pack(notification, notifieeId, {});

		if (packed == null || (follow && !await this.canDispatchFollow(follow, false))) return null;

		// Publish notification event
		this.globalEventService.publishMainStream(notifieeId, 'notification', packed);

		// 2秒経っても(今回作成した)通知が既読にならなかったら「未読の通知がありますよ」イベントを発行する
		// テスト通知の場合は即時発行
		const interval = notification.type === 'test' ? 0 : 2000;
		setTimeout(interval, 'unread notification', { signal: this.#shutdownController.signal }).then(async () => {
			if (follow) {
				if (!await this.canDispatchFollow(follow, true)) return;
			} else {
				const latestReadNotificationId = await this.redisClient.get(`latestReadNotification:${notifieeId}`);
				if (latestReadNotificationId && compareRedisStreamIds(latestReadNotificationId, redisId) >= 0) return;
			}
			this.globalEventService.publishMainStream(notifieeId, 'unreadNotification', packed);
			const pending = follow;
			if (pending) {
				await this.pushNotificationService.pushNotification(notifieeId, 'notification', packed, () => this.canDispatchFollow(pending, true));
			} else {
				await this.pushNotificationService.pushNotification(notifieeId, 'notification', packed);
			}

			if (type === 'follow') this.emailNotificationFollow(notifieeId, await this.usersRepository.findOneByOrFail({ id: notifierId! }));
			if (type === 'receiveFollowRequest') this.emailNotificationReceiveFollowRequest(notifieeId, await this.usersRepository.findOneByOrFail({ id: notifierId! }));
		}, () => { /* aborted, ignore it */ }).catch(() => logger.warn('Failed to dispatch an unread notification.'));

		return notification;
	}

	// A stalled verification must not leave pending commands on the shared
	// connection. Reuse one lazy reader and discard only that socket on timeout.
	private getFollowReader(): Redis.Redis {
		if (!this.followReader || this.followReader.status === 'end') {
			this.followReader = this.redisClient.duplicate({
				lazyConnect: true,
				enableOfflineQueue: true,
				autoResendUnfulfilledCommands: false,
				retryStrategy: () => null,
				sentinelRetryStrategy: () => null,
				reconnectOnError: () => false,
			});
			this.followReader.on('error', () => logger.warn('Follow notification reader connection failed.'));
		}
		return this.followReader;
	}

	private closeFollowReader(reader: Redis.Redis | undefined): void {
		// A concurrent check may already have replaced this socket.
		if (!reader || this.followReader !== reader) return;
		this.followReader = undefined;
		reader.disconnect();
	}

	private async canDispatchFollow(follow: PendingFollow, unreadOnly: boolean): Promise<boolean> {
		// Retry a transient read failure once. Never reuse an authorization
		// that could predate a completed cleanup.
		for (let attempt = 0; attempt < 2; attempt++) {
			if (this.#shutdownController.signal.aborted) return false;
			let reader: Redis.Redis | undefined;
			const started = performance.now();
			const expired = Promise.withResolvers<never>();
			const timer = globalThis.setTimeout(() => expired.reject(new Error('Follow notification check timed out.')), followDispatchWindowMs);
			try {
				reader = this.getFollowReader();
				const state = await Promise.race([readFollowForDispatch(reader, follow, unreadOnly), expired.promise]);
				this.#shutdownController.signal.throwIfAborted();
				if (state === false) return false;
				if (typeof state === 'string' && compareRedisStreamIds(state, follow.streamId) >= 0) return false;
				if (performance.now() - started < followDispatchWindowMs) return true;
			} catch {
				this.closeFollowReader(reader);
			} finally {
				clearTimeout(timer);
			}
		}
		logger.warn('Could not verify a pending follow notification. Skipping delivery.');
		return false;
	}

	// TODO
	//const locales = await import('i18n');

	// TODO: locale ファイルをクライアント用とサーバー用で分けたい

	@bindThis
	private async emailNotificationFollow(userId: MiUser['id'], follower: MiUser) {
		/*
		const userProfile = await UserProfiles.findOneByOrFail({ userId: userId });
		if (!userProfile.email || !userProfile.emailNotificationTypes.includes('follow')) return;
		const locale = locales[userProfile.lang ?? 'ja-JP'];
		const i18n = new I18n(locale);
		// TODO: render user information html
		sendEmail(userProfile.email, i18n.ts._email._follow.title, `${follower.name} (@${Acct.toString(follower)})`, `${follower.name} (@${Acct.toString(follower)})`);
		*/
	}

	@bindThis
	private async emailNotificationReceiveFollowRequest(userId: MiUser['id'], follower: MiUser) {
		/*
		const userProfile = await UserProfiles.findOneByOrFail({ userId: userId });
		if (!userProfile.email || !userProfile.emailNotificationTypes.includes('receiveFollowRequest')) return;
		const locale = locales[userProfile.lang ?? 'ja-JP'];
		const i18n = new I18n(locale);
		// TODO: render user information html
		sendEmail(userProfile.email, i18n.ts._email._receiveFollowRequest.title, `${follower.name} (@${Acct.toString(follower)})`, `${follower.name} (@${Acct.toString(follower)})`);
		*/
	}

	@bindThis
	public async flushAllNotifications(userId: MiUser['id']) {
		await Promise.all([
			this.redisClient.del(`notificationTimeline:${userId}`),
			this.redisClient.del(`latestReadNotification:${userId}`),
		]);
		this.globalEventService.publishMainStream(userId, 'notificationFlushed');
	}

	@bindThis
	public dispose(): void {
		this.#shutdownController.abort();
		this.closeFollowReader(this.followReader);
	}

	private toXListId(id: string, sequenceBits = 64): string {
		const { date, additional } = this.idService.parseFull(id);
		// Redis Stream sequenceはunit64制約があるため、収まらない場合は下位64bitを取る
		return date.toString() + '-' + BigInt.asUintN(sequenceBits, additional).toString();
	}

	private async resolvePaginationCursor(key: string, id: string): Promise<string> {
		const current = this.toXListId(id);
		const legacy = this.toXListId(id, 24);
		const normalizedId = id.toLowerCase();

		// Older notification streams used 24 bits for the sequence. Match the payload
		// as different notification IDs can map to the same legacy Stream ID.
		const candidates = await Promise.all([...new Set([current, legacy])].map(streamId =>
			this.redisClient.xrange(key, streamId, streamId)));
		for (const entries of candidates) {
			if (entries.length === 0) continue;
			const [streamId, fields] = entries[0];
			if ((JSON.parse(fields[1]) as MiNotification).id.toLowerCase() === normalizedId) {
				return streamId;
			}
		}

		// Date-based cursors and IDs outside the retained stream use the computed bound.
		return current;
	}

	@bindThis
	public async getNotifications(
		userId: MiUser['id'],
		{
			sinceId,
			untilId,
			limit = 20,
			includeTypes,
			excludeTypes,
		}: {
			sinceId?: string,
			untilId?: string,
			limit?: number,
			// any extra types are allowed, those are no-op
			includeTypes?: (MiNotification['type'] | string)[],
			excludeTypes?: (MiNotification['type'] | string)[],
		},
	): Promise<MiNotification[]> {
		const key = `notificationTimeline:${userId}`;
		let [sinceTime, untilTime] = await Promise.all([
			sinceId ? this.resolvePaginationCursor(key, sinceId) : null,
			untilId ? this.resolvePaginationCursor(key, untilId) : null,
		]);
		const forward = sinceTime != null && untilTime == null;

		let notifications: MiNotification[];
		for (; ;) {
			let notificationsRes: [id: string, fields: string[]][];

			// sinceidのみの場合は古い順、そうでない場合は新しい順。 QueryService.makePaginationQueryも参照
			if (forward) {
				notificationsRes = await this.redisClient.xrange(
					key,
					'(' + sinceTime,
					'+',
					'COUNT', limit);
			} else {
				notificationsRes = await this.redisClient.xrevrange(
					key,
					untilTime ? '(' + untilTime : '+',
					sinceTime ? '(' + sinceTime : '-',
					'COUNT', limit);
			}

			if (notificationsRes.length === 0) {
				return [];
			}

			notifications = notificationsRes.map(x => JSON.parse(x[1][1])) as MiNotification[];

			if (includeTypes && includeTypes.length > 0) {
				notifications = notifications.filter(notification => includeTypes.includes(notification.type));
			} else if (excludeTypes && excludeTypes.length > 0) {
				notifications = notifications.filter(notification => !excludeTypes.includes(notification.type));
			}

			if (notifications.length !== 0) {
				// 通知が１件以上ある場合は返す
				break;
			}

			// フィルタしたことで通知が0件になった場合、次のページを取得する
			if (forward) {
				sinceTime = notificationsRes[notificationsRes.length - 1][0];
			} else {
				untilTime = notificationsRes[notificationsRes.length - 1][0];
			}
		}

		return notifications;
	}

	@bindThis
	public onApplicationShutdown(signal?: string | undefined): void {
		this.dispose();
	}
}
