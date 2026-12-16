/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { bindThis } from '@/decorators.js';
import { shouldDeliverByDimension } from '@/misc/dimension.js';
import { isInstanceMuted } from '@/misc/is-instance-muted.js';
import { isUserRelated } from '@/misc/is-user-related.js';
import { isQuotePacked, isRenotePacked } from '@/misc/is-renote.js';
import { isChannelRelated } from '@/misc/is-channel-related.js';
import type { Awaitable } from '@/types.js';
import type { Packed } from '@/misc/json-schema.js';
import type { JsonObject, JsonValue } from '@/misc/json-value.js';
import type Connection from './Connection.js';
import type { Type } from '@nestjs/common';

/**
 * Stream channel
 */
// eslint-disable-next-line import/no-default-export
export default abstract class Channel {
	protected connection: Connection;
	public id: string;
	public dimension: number | null;
	public abstract readonly chName: string;
	public static readonly shouldShare: boolean;
	public static readonly requireCredential: boolean;
	public static readonly kind: string | null;

	protected get user() {
		return this.connection.user;
	}

	protected get userProfile() {
		return this.connection.userProfile;
	}

	protected get iAmModerator() {
		return this.connection.isModerator;
	}

	protected get following() {
		return this.connection.following;
	}

	protected get userIdsWhoMeMuting() {
		return this.connection.userIdsWhoMeMuting;
	}

	protected get userIdsWhoMeMutingRenotes() {
		return this.connection.userIdsWhoMeMutingRenotes;
	}

	protected get userIdsWhoBlockingMe() {
		return this.connection.userIdsWhoBlockingMe;
	}

	protected get userMutedInstances() {
		return this.connection.userMutedInstances;
	}

	protected get followingChannels() {
		return this.connection.followingChannels;
	}

	protected get mutingChannels() {
		return this.connection.mutingChannels;
	}

	protected get subscriber() {
		return this.connection.subscriber;
	}

	protected isNoteVisibleForMe(note: Packed<'Note'>): boolean {
		// This code must always be synchronized with the checks in QueryService.generateVisibilityQuery.
		const meId = this.connection.user?.id ?? null;

		// visibility が specified かつ自分が指定されていなかったら非表示
		if (note.visibility === 'specified') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else {
				// 指定されているかどうか
				return note.visibleUserIds?.some(id => meId === id) ?? false;
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (note.visibility === 'followers') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else if (note.reply && (meId === note.reply.userId)) {
				// 自分の投稿に対するリプライ
				return true;
			} else if (note.mentions && note.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return true;
			} else {
				// フォロワーかどうか
				return Object.hasOwn(this.following, note.userId);
			}
		}

		return true;
	}

	/*
	 * ミュートとブロックされてるを処理する
	 */
	protected isNoteMutedOrBlocked(note: Packed<'Note'>): boolean {
		// 流れてきたNoteがインスタンスミュートしたインスタンスが関わる
		if (isInstanceMuted(note, this.userMutedInstances)) return true;

		// 流れてきたNoteがミュートしているユーザーが関わる
		if (isUserRelated(note, this.userIdsWhoMeMuting)) return true;
		// 流れてきたNoteがブロックされているユーザーが関わる
		if (isUserRelated(note, this.userIdsWhoBlockingMe)) return true;

		// 流れてきたNoteがリノートをミュートしてるユーザが行ったもの
		if (isRenotePacked(note) && !isQuotePacked(note) && this.userIdsWhoMeMutingRenotes.has(note.user.id)) return true;

		// 流れてきたNoteがミュートしているチャンネルと関わる
		if (isChannelRelated(note, this.mutingChannels)) return true;

		return false;
	}

	protected shouldDeliverByDimension(note: Packed<'Note'>): boolean {
		return shouldDeliverByDimension(note, this.dimension, this.user?.id);
	}

	protected canUseNoteJsonCache(note: Packed<'Note'>): boolean {
		return this.connection.canUseNoteJsonCache(note);
	}

	constructor(request: ChannelRequest) {
		this.id = request.id;
		this.connection = request.connection;
		this.dimension = request.dimension ?? null;
	}

	// The object overload forwards an unchanged event from the shared stream.
	public send(payload: { type: string, body: JsonValue }): void;
	public send(type: string, payload: JsonValue): void;
	@bindThis
	public send(typeOrPayload: { type: string, body: JsonValue } | string, payload?: JsonValue) {
		if (typeof typeOrPayload !== 'string') {
			this.connection.sendSharedChannelMessage(this.id, typeOrPayload.type, typeOrPayload.body);
			return;
		}

		this.connection.sendMessageToWs('channel', {
			id: this.id,
			type: typeOrPayload,
			body: payload,
		});
	}

	/**
	 * チャンネルの初期化処理（接続時点での接続可否チェックを兼ねる）
	 *
	 * - `void / Promise<void>` を返す場合は、チェックなし
	 * - `true / Promise<true>` を返す場合は、接続可能
	 * - `false / Promise<false>` を返す場合は、接続不可（接続を切断）
	 */
	public abstract init(params: JsonObject): Awaitable<void | boolean>;

	public dispose?(): void;

	public onMessage?(type: string, body: JsonValue): void;
}

export interface ChannelRequest {
	id: string,
	connection: Connection,
	dimension?: number | null,
}

export interface ChannelConstructor<T extends boolean> extends Type<Channel> {
	shouldShare: boolean;
	requireCredential: T;
	kind: T extends true ? string : string | null | undefined;
}
