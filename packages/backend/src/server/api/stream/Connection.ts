/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as WebSocket from 'ws';
import { ContextIdFactory, ModuleRef, REQUEST } from '@nestjs/core';
import { Inject, Injectable, Scope } from '@nestjs/common';
import { isJsonObject } from '@/misc/json-value.js';
import type { JsonObject, JsonValue } from '@/misc/json-value.js';
import { ChannelMutingService } from '@/core/ChannelMutingService.js';
import { ChannelFollowingService } from '@/core/ChannelFollowingService.js';
import type { GlobalEvents, StreamEventEmitter } from '@/core/GlobalEventService.js';
import { MiFollowing, MiUserProfile } from '@/models/_.js';
import { CacheService } from '@/core/CacheService.js';
import Logger from '@/logger.js';
import { bindThis } from '@/decorators.js';
import { NotificationService } from '@/core/NotificationService.js';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type { MiUser } from '@/models/User.js';
import type { MiMeta } from '@/models/_.js';
import type { Packed } from '@/misc/json-schema.js';
import { RoleService } from '@/core/RoleService.js';
import { normalizeDimension } from '@/misc/dimension.js';
import { isNoteCacheableForVisitor } from '@/misc/is-note-cacheable-for-visitor.js';
import { DI } from '@/di-symbols.js';
import { MainChannel } from '@/server/api/stream/channels/main.js';
import { HomeTimelineChannel } from '@/server/api/stream/channels/home-timeline.js';
import { LocalTimelineChannel } from '@/server/api/stream/channels/local-timeline.js';
import { HybridTimelineChannel } from '@/server/api/stream/channels/hybrid-timeline.js';
import { GlobalTimelineChannel } from '@/server/api/stream/channels/global-timeline.js';
import { UserListChannel } from '@/server/api/stream/channels/user-list.js';
import { HashtagChannel } from '@/server/api/stream/channels/hashtag.js';
import { RoleTimelineChannel } from '@/server/api/stream/channels/role-timeline.js';
import { AntennaChannel } from '@/server/api/stream/channels/antenna.js';
import { ChannelChannel } from '@/server/api/stream/channels/channel.js';
import { DriveChannel } from '@/server/api/stream/channels/drive.js';
import { QueueStatsChannel } from '@/server/api/stream/channels/queue-stats.js';
import { AdminChannel } from '@/server/api/stream/channels/admin.js';
import { ChatUserChannel } from '@/server/api/stream/channels/chat-user.js';
import { ChatRoomChannel } from '@/server/api/stream/channels/chat-room.js';
import { ReversiChannel } from '@/server/api/stream/channels/reversi.js';
import { ReversiGameChannel } from '@/server/api/stream/channels/reversi-game.js';
import type { ChannelRequest } from './channel.js';
import type { ChannelConstructor } from './channel.js';
import type Channel from './channel.js';
import type { EventEmitter } from 'events';

const logger = new Logger('stream');

const MAX_CHANNELS_PER_CONNECTION = 32;
export const MAX_SEND_BUFFER_BYTES = 16 * 1024 * 1024;

type EncodedMessage = { json: string, bytes: number };

// Only reuse encodings of read-only stream events. Viewer-specific payloads use sendMessageToWs.
const broadcastMessages = new WeakMap<GlobalEvents['broadcast']['payload'], EncodedMessage>();
const sharedChannelBodies = new WeakMap<object, EncodedMessage>();

function encodeMessage(payload: JsonObject): EncodedMessage {
	const json = JSON.stringify(payload);
	return { json, bytes: Buffer.byteLength(json) };
}

// Clients probe for half-open sockets with a raw "ping" (or {"type":"ping"}) and treat this reply as proof of liveness.
const PONG_MESSAGE = encodeMessage({ type: 'pong' });

function encodeSharedChannelBody(body: JsonValue | undefined): EncodedMessage {
	if (body != null && typeof body === 'object') {
		const cached = sharedChannelBodies.get(body);
		if (cached !== undefined) return cached;
	}

	// Serialize in a property named "body" so omission and toJSON's key match the wire format.
	const serialized = JSON.stringify({ body });
	const json = serialized === '{}' ? '' : ',' + serialized.slice(1, -1);
	const encoded = { json, bytes: Buffer.byteLength(json) };
	if (body != null && typeof body === 'object') sharedChannelBodies.set(body, encoded);
	return encoded;
}

/**
 * Main stream connection
 */
@Injectable({ scope: Scope.TRANSIENT })
// eslint-disable-next-line import/no-default-export
export default class Connection {
	public user?: MiUser;
	public token?: MiAccessToken;
	private wsConnection?: WebSocket.WebSocket;
	public subscriber: StreamEventEmitter;
	private channels: Map<string, Channel> = new Map();
	private channelTokens: Map<string, symbol> = new Map();
	private disposed = false;
	private subscribingNotes = new Map<string, number>();
	public userProfile: MiUserProfile | null = null;
	public isModerator = false;
	public following: Record<string, Pick<MiFollowing, 'withReplies'> | undefined> = {};
	public followingChannels: Set<string> = new Set();
	public mutingChannels: Set<string> = new Set();
	public userIdsWhoMeMuting: Set<string> = new Set();
	public userIdsWhoBlockingMe: Set<string> = new Set();
	public userIdsWhoMeMutingRenotes: Set<string> = new Set();
	public userMutedInstances: Set<string> = new Set();
	private fetchIntervalId: NodeJS.Timeout | null = null;

	constructor(
		private moduleRef: ModuleRef,
		private notificationService: NotificationService,
		private cacheService: CacheService,
		private roleService: RoleService,
		private channelFollowingService: ChannelFollowingService,
		private channelMutingService: ChannelMutingService,
		@Inject(DI.meta)
		private meta: MiMeta,
		@Inject(REQUEST)
		request: ConnectionRequest,
	) {
		if (request.user) this.user = request.user;
		if (request.token) this.token = request.token;
	}

	public normalizeDimension(value: number | null | undefined): number | null {
		return normalizeDimension(value, this.meta.dimensions || 1);
	}

	public canUseNoteJsonCache(note: Packed<'Note'>): boolean {
		return isNoteCacheableForVisitor(note, this.meta.ugcVisibilityForVisitor);
	}

	@bindThis
	public async fetch() {
		if (this.isDisposed() || this.user == null) return;
		const [
			userProfile,
			following,
			followingChannels,
			mutingChannels,
			userIdsWhoMeMuting,
			userIdsWhoBlockingMe,
			userIdsWhoMeMutingRenotes,
		] = await Promise.all([
			this.cacheService.userProfileCache.fetch(this.user.id),
			this.cacheService.userFollowingsCache.fetch(this.user.id),
			this.channelFollowingService.userFollowingChannelsCache.fetch(this.user.id),
			this.channelMutingService.mutingChannelsCache.fetch(this.user.id),
			this.cacheService.userMutingsCache.fetch(this.user.id),
			this.cacheService.userBlockedCache.fetch(this.user.id),
			this.cacheService.renoteMutingsCache.fetch(this.user.id),
		]);
		if (this.isDisposed()) return;

		this.userProfile = userProfile;
		this.following = following;
		this.followingChannels = followingChannels;
		this.mutingChannels = mutingChannels;
		this.userIdsWhoMeMuting = userIdsWhoMeMuting;
		this.userIdsWhoBlockingMe = userIdsWhoBlockingMe;
		this.userIdsWhoMeMutingRenotes = userIdsWhoMeMutingRenotes;
		this.userMutedInstances = new Set(userProfile.mutedInstances);
	}

	@bindThis
	public async init() {
		if (!this.isDisposed() && this.user != null) {
			await this.fetch();
			if (this.isDisposed()) return;

			const isModerator = await this.roleService.isModerator(this.user);
			if (this.isDisposed()) return;

			this.isModerator = isModerator;

			this.fetchIntervalId ??= setInterval(() => {
				this.fetch().catch(() => {});
			}, 1000 * 10);
		}
	}

	@bindThis
	public async listen(subscriber: EventEmitter, wsConnection: WebSocket.WebSocket) {
		if (this.isDisposed()) return;

		this.subscriber = subscriber;

		this.wsConnection = wsConnection;
		this.wsConnection.on('message', this.onWsConnectionMessage);

		this.subscriber.on('broadcast', this.onBroadcastMessage);
	}

	/**
	 * クライアントからメッセージ受信時
	 */
	@bindThis
	private async onWsConnectionMessage(data: WebSocket.RawData) {
		const text = data.toString();

		// Plain-text frames are not JSON: "ping" asks for a pong, while the legacy heartbeat "h" needs no reply.
		if (text === 'ping') {
			this.sendPong();
			return;
		}

		let obj: JsonValue;

		try {
			obj = JSON.parse(text);
		} catch (_) {
			return;
		}

		if (!isJsonObject(obj)) return;

		const { type, body } = obj;

		switch (type) {
			case 'ping': this.sendPong(); break;
			case 'readNotification': this.onReadNotification(); break;
			case 'subNote': this.onSubscribeNote(body); break;
			case 's': this.onSubscribeNote(body); break; // alias
			case 'sr': this.onSubscribeNote(body); break;
			case 'unsubNote': this.onUnsubscribeNote(body); break;
			case 'un': this.onUnsubscribeNote(body); break; // alias
			case 'connect': this.onChannelConnectRequested(body); break;
			case 'disconnect': this.onChannelDisconnectRequested(body); break;
			case 'channel': this.onChannelMessageRequested(body); break;
			case 'ch': this.onChannelMessageRequested(body); break; // alias
		}
	}

	private sendPong() {
		this.sendToOpenSocket(() => PONG_MESSAGE);
	}

	@bindThis
	private onBroadcastMessage(data: GlobalEvents['broadcast']['payload']) {
		this.sendToOpenSocket(() => {
			let message = broadcastMessages.get(data);
			if (message === undefined) {
				message = encodeMessage({ type: data.type, body: data.body });
				broadcastMessages.set(data, message);
			}
			return message;
		});
	}

	@bindThis
	private onReadNotification() {
		if (!this.user) return;
		this.notificationService.readAllNotification(this.user.id).catch(error => {
			logger.warn({ message: 'Failed to mark notifications as read', error });
		});
	}

	/**
	 * 投稿購読要求時
	 */
	@bindThis
	private onSubscribeNote(payload: JsonValue | undefined) {
		if (!isJsonObject(payload)) return;
		if (!payload.id || typeof payload.id !== 'string') return;

		const current = this.subscribingNotes.get(payload.id) ?? 0;
		const updated = current + 1;
		this.subscribingNotes.set(payload.id, updated);

		if (updated === 1) {
			this.subscriber.on(`noteStream:${payload.id}`, this.onNoteStreamMessage);
		}
	}

	/**
	 * 投稿購読解除要求時
	 */
	@bindThis
	private onUnsubscribeNote(payload: JsonValue | undefined) {
		if (!isJsonObject(payload)) return;
		if (!payload.id || typeof payload.id !== 'string') return;

		const current = this.subscribingNotes.get(payload.id);
		if (current == null) return;
		if (current === 1) {
			this.subscribingNotes.delete(payload.id);
			this.subscriber.off(`noteStream:${payload.id}`, this.onNoteStreamMessage);
		} else {
			this.subscribingNotes.set(payload.id, current - 1);
		}
	}

	@bindThis
	private async onNoteStreamMessage(data: GlobalEvents['note']['payload']) {
		// 自分自身ではないかつ
		if (data.body.userId !== this.user?.id) {
			// 公開範囲が指名で自分が含まれてない
			if (data.body.visibility === 'specified' && (this.user == null || !data.body.visibleUserIds.includes(this.user.id))) {
				return;
			}

			// 公開範囲がフォロワーで自分がフォロワーでない
			if (data.body.visibility === 'followers' && (this.user == null || (!Object.hasOwn(this.following, data.body.userId) && data.body.replyUserId !== this.user.id && !(Array.isArray(data.body.mentions) && data.body.mentions.includes(this.user.id))))) {
				return;
			}
		}

		this.sendMessageToWs('noteUpdated', {
			id: data.body.id,
			type: data.type,
			body: data.body.body,
		});
	}

	/**
	 * チャンネル接続要求時
	 */
	@bindThis
	private onChannelConnectRequested(payload: JsonValue | undefined) {
		if (!isJsonObject(payload)) return;
		const { channel, id, params, pong } = payload;
		if (typeof id !== 'string') return;
		if (typeof channel !== 'string') return;
		if (typeof pong !== 'boolean' && typeof pong !== 'undefined' && pong !== null) return;
		if (typeof params !== 'undefined' && !isJsonObject(params)) return;
		// A rejected connection request has no response in the streaming protocol.
		this.connectChannel(id, params, channel, pong ?? undefined).catch(() => {});
	}

	/**
	 * チャンネル切断要求時
	 */
	@bindThis
	private onChannelDisconnectRequested(payload: JsonValue | undefined) {
		if (!isJsonObject(payload)) return;
		const { id } = payload;
		if (typeof id !== 'string') return;
		this.disconnectChannel(id);
	}

	/**
	 * クライアントにメッセージ送信
	 */
	@bindThis
	public sendMessageToWs(type: string, payload: JsonObject) {
		this.sendToOpenSocket(() => encodeMessage({ type, body: payload }));
	}

	// The body must be unchanged for the lifetime of the stream event.
	public sendSharedChannelMessage(id: string, type: string, body: JsonValue | undefined) {
		this.sendToOpenSocket(() => {
			const header = JSON.stringify({ id, type }).slice(0, -1);
			const prefix = '{"type":"channel","body":' + header;
			const encodedBody = encodeSharedChannelBody(body);
			return {
				json: prefix + encodedBody.json + '}}',
				bytes: Buffer.byteLength(prefix) + encodedBody.bytes + 2,
			};
		});
	}

	private sendToOpenSocket(encode: () => EncodedMessage) {
		const connection = this.wsConnection;
		if (!connection || connection.readyState !== WebSocket.WebSocket.OPEN) return;

		const buffered = connection.bufferedAmount;
		if (buffered >= MAX_SEND_BUFFER_BYTES) {
			connection.terminate();
			return;
		}

		const { json, bytes } = encode();
		if (buffered + bytes > MAX_SEND_BUFFER_BYTES) {
			connection.terminate();
			return;
		}
		connection.send(json);
	}

	/**
	 * チャンネルに接続
	 */
	@bindThis
	public async connectChannel(id: string, params: JsonObject | undefined, channel: string, pong = false) {
		if (this.isDisposed()) return;

		if (this.channels.has(id) || this.channelTokens.has(id)) {
			this.disconnectChannel(id);
		}

		if (this.channelTokens.size >= MAX_CHANNELS_PER_CONNECTION) {
			return;
		}

		const channelConstructor = this.getChannelConstructor(channel);

		if (channelConstructor.requireCredential && this.user == null) {
			return;
		}

		if (this.token && ((channelConstructor.kind && !this.token.permission.some(p => p === channelConstructor.kind))
			|| (!channelConstructor.kind && channelConstructor.requireCredential))) {
			return;
		}

		// 共有可能チャンネルに接続しようとしていて、かつそのチャンネルに既に接続していたら無意味なので無視
		const alreadyShared = () => channelConstructor.shouldShare && this.channels.values().some(c => c.chName === channel);
		if (alreadyShared()) return;

		const token = Symbol();
		this.channelTokens.set(id, token);
		let ch: Channel | undefined;
		let valid: boolean | void;
		try {
			const contextId = ContextIdFactory.create();
			const dimension = typeof params?.dimension === 'number' ? params.dimension : null;
			this.moduleRef.registerRequestByContextId<ChannelRequest>({
				id,
				connection: this,
				dimension: this.normalizeDimension(dimension) ?? 0,
			}, contextId);
			ch = await this.moduleRef.create<Channel>(channelConstructor, contextId);
			if (this.isDisposed() || this.channelTokens.get(id) !== token) return;
			if (alreadyShared()) {
				this.channelTokens.delete(id);
				return;
			}

			this.channels.set(ch.id, ch);
			valid = await ch.init(params ?? {});
		} catch (err) {
			if (ch && this.channels.get(ch.id) === ch) this.channels.delete(ch.id);
			if (this.channelTokens.get(id) === token) this.channelTokens.delete(id);
			try {
				ch?.dispose?.();
			} catch {
				// Preserve the initialization error.
			}
			throw err;
		}

		if (this.isDisposed() || this.channelTokens.get(id) !== token) {
			// Initialization can add subscriptions or timers after disconnectChannel has run.
			if (this.channels.get(ch.id) === ch) this.channels.delete(ch.id);
			ch.dispose?.();
			return;
		}
		if (typeof valid === 'boolean' && !valid) {
			// 初期化処理の結果、接続拒否されたので切断
			this.disconnectChannel(id);
			return;
		}

		if (pong) {
			this.sendMessageToWs('connected', {
				id: id,
			});
		}
	}

	@bindThis
	public getChannelConstructor(name: string): ChannelConstructor<boolean> {
		switch (name) {
			case 'main': return MainChannel;
			case 'homeTimeline': return HomeTimelineChannel;
			case 'localTimeline': return LocalTimelineChannel;
			case 'hybridTimeline': return HybridTimelineChannel;
			case 'globalTimeline': return GlobalTimelineChannel;
			case 'userList': return UserListChannel;
			case 'hashtag': return HashtagChannel;
			case 'roleTimeline': return RoleTimelineChannel;
			case 'antenna': return AntennaChannel;
			case 'channel': return ChannelChannel;
			case 'drive': return DriveChannel;
			case 'queueStats': return QueueStatsChannel;
			case 'admin': return AdminChannel;
			case 'chatUser': return ChatUserChannel;
			case 'chatRoom': return ChatRoomChannel;
			case 'reversi': return ReversiChannel;
			case 'reversiGame': return ReversiGameChannel;

			default:
				throw new Error(`no such channel: ${name}`);
		}
	}

	/**
	 * チャンネルから切断
	 * @param id チャンネルコネクションID
	 */
	@bindThis
	public disconnectChannel(id: string) {
		this.channelTokens.delete(id);
		const channel = this.channels.get(id);
		this.channels.delete(id);
		channel?.dispose?.();
	}

	/**
	 * チャンネルへメッセージ送信要求時
	 * @param data メッセージ
	 */
	@bindThis
	private onChannelMessageRequested(data: JsonValue | undefined) {
		if (!isJsonObject(data)) return;
		if (typeof data.id !== 'string') return;
		if (typeof data.type !== 'string') return;
		if (typeof data.body === 'undefined') return;

		const channel = this.channels.get(data.id);
		if (channel != null && channel.onMessage != null) {
			channel.onMessage(data.type, data.body);
		}
	}

	private isDisposed(): boolean {
		return this.disposed;
	}

	/**
	 * ストリームが切れたとき
	 */
	@bindThis
	public dispose() {
		if (this.isDisposed()) return;
		this.disposed = true;

		if (this.fetchIntervalId) clearInterval(this.fetchIntervalId);
		this.fetchIntervalId = null;
		if (this.wsConnection) {
			this.wsConnection.off('message', this.onWsConnectionMessage);
			this.subscriber.off('broadcast', this.onBroadcastMessage);
		}
		for (const id of this.subscribingNotes.keys()) {
			this.subscriber.off(`noteStream:${id}`, this.onNoteStreamMessage);
		}
		this.subscribingNotes.clear();
		this.channelTokens.clear();
		for (const c of this.channels.values()) {
			try {
				c.dispose?.();
			} catch {
				// Continue disposing remaining channels so their timers and listeners are released.
			}
		}
		this.channels.clear();
	}
}

export interface ConnectionRequest {
	user: MiUser | null | undefined,
	token: MiAccessToken | null | undefined,
}
