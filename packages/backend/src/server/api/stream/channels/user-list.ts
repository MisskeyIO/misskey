/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, Scope } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import type { MiUserListMembership, UserListMembershipsRepository, UserListsRepository } from '@/models/_.js';
import type { Packed } from '@/misc/json-schema.js';
import { RoleService } from '@/core/RoleService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import Logger from '@/logger.js';
import { isRenotePacked, isQuotePacked } from '@/misc/is-renote.js';
import type { JsonObject } from '@/misc/json-value.js';
import { NoteStreamingHidingService } from '../NoteStreamingHidingService.js';
import Channel, { type ChannelRequest } from '../channel.js';

const logger = new Logger('stream').createSubLogger('userList');

type Memberships = Record<string, Pick<MiUserListMembership, 'withReplies'> | undefined>;
const emptyMemberships: Memberships = Object.create(null);
const membershipTrackers = new Map<string, UserListMembershipTracker>();

class UserListMembershipTracker {
	public memberships: Memberships = emptyMemberships;
	private subscribers = 0;
	private clock?: NodeJS.Timeout;
	private refreshing = false;

	constructor(
		private readonly listId: string,
		private readonly repository: UserListMembershipsRepository,
	) {}

	public subscribe() {
		this.subscribers++;
		if (this.clock !== undefined) return;

		this.clock = setInterval(() => { void this.refresh(); }, 5000);
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- timer shims may omit unref
		this.clock.unref?.();
		void this.refresh();
	}

	public unsubscribe() {
		if (--this.subscribers !== 0) return;

		clearInterval(this.clock);
		this.clock = undefined;
		membershipTrackers.delete(this.listId);
	}

	private async refresh() {
		if (this.refreshing || this.clock === undefined) return;
		this.refreshing = true;
		try {
			const rows = await this.repository.find({
				where: { userListId: this.listId },
				select: { userId: true, withReplies: true },
			});
			if (this.subscribers === 0) return;

			const memberships: Memberships = Object.create(null);
			for (const { userId, withReplies } of rows) {
				memberships[userId] = { withReplies };
			}
			this.memberships = memberships;
		} catch (error) {
			logger.warn({ message: 'Failed to refresh user list memberships', error });
		} finally {
			this.refreshing = false;
		}
	}
}

@Injectable({ scope: Scope.TRANSIENT })
export class UserListChannel extends Channel {
	public readonly chName = 'userList';
	public static shouldShare = false;
	public static requireCredential = false as const;
	private listId: string;
	private membershipTracker?: UserListMembershipTracker;
	private disposed = false;
	private withFiles: boolean;
	private withRenotes: boolean;
	private minimize: boolean;

	constructor(
		@Inject(DI.userListsRepository)
		private userListsRepository: UserListsRepository,

		@Inject(DI.userListMembershipsRepository)
		private userListMembershipsRepository: UserListMembershipsRepository,

		@Inject(REQUEST)
		request: ChannelRequest,

		private roleService: RoleService,
		private noteEntityService: NoteEntityService,
		private noteStreamingHidingService: NoteStreamingHidingService,
	) {
		super(request);
	}

	private get membershipsMap(): Memberships {
		return this.membershipTracker?.memberships ?? emptyMemberships;
	}

	@bindThis
	public async init(params: JsonObject): Promise<boolean> {
		if (this.isDisposed() || !this.user || typeof params.listId !== 'string') return false;
		this.listId = params.listId;
		this.withFiles = !!(params.withFiles ?? false);
		this.withRenotes = !!(params.withRenotes ?? true);
		this.minimize = !!(params.minimize ?? false);

		// Check existence and owner
		const listExist = await this.userListsRepository.exists({
			where: {
				id: this.listId,
				userId: this.user.id,
			},
		});
		if (!listExist || this.isDisposed()) return false;

		// Subscribe stream
		this.subscriber.on(`userListStream:${this.listId}`, this.send);

		this.subscriber.on('notesStream', this.onNote);

		let tracker = membershipTrackers.get(this.listId);
		if (tracker === undefined) {
			tracker = new UserListMembershipTracker(this.listId, this.userListMembershipsRepository);
			membershipTrackers.set(this.listId, tracker);
		}
		this.membershipTracker = tracker;
		tracker.subscribe();

		return true;
	}

	@bindThis
	private async onNote(sourceNote: Packed<'Note'>) {
		let note = sourceNote;
		if (!this.user || this.isDisposed()) return;
		const userId = this.user.id;
		const isMe = userId === note.userId;

		// ファイルを含まない投稿は除外
		if (this.withFiles && (note.fileIds == null || note.fileIds.length === 0)) return;
		if (this.withFiles && (note.files === undefined || note.files.length === 0)) return;

		const membership = this.membershipsMap[note.userId];
		if (membership === undefined) return;

		if (!this.isNoteVisibleForMe(note)) return;

		if (note.reply) {
			const reply = note.reply;
			if (membership.withReplies) {
				// 自分のフォローしていないユーザーの visibility: followers な投稿への返信は弾く
				if (reply.visibility === 'followers' && !Object.hasOwn(this.following, reply.userId)) return;
				// 自分の見ることができないユーザーの visibility: specified な投稿への返信は弾く
				if (reply.visibility === 'specified' && !reply.visibleUserIds?.includes(userId)) return;
			} else if (reply.userId !== userId && !isMe && reply.userId !== note.userId) {
				// 「チャンネル接続主への返信」でもなければ、「チャンネル接続主が行った返信」でもなければ、「投稿者の投稿者自身への返信」でもない場合
				return;
			}
		}

		// 純粋なリノート（引用リノートでないリノート）の場合
		if (note.renote && isRenotePacked(note) && !isQuotePacked(note)) {
			if (!this.withRenotes) return;
			if (note.renote.reply) {
				const reply = note.renote.reply;
				// 自分のフォローしていないユーザーの visibility: followers な投稿への返信のリノートは弾く
				if (reply.visibility === 'followers' && !Object.hasOwn(this.following, reply.userId)) return;
			}
		}

		if (!(await this.noteEntityService.isLanguageVisibleToMe(note, userId))) return;

		if (this.isNoteMutedOrBlocked(note)) return;

		const filtered = await this.noteStreamingHidingService.filter(note, userId, this.following);
		if (!filtered || this.isDisposed()) return;
		note = filtered;

		if (isRenotePacked(note) && !isQuotePacked(note)) {
			if (note.renote && Object.keys(note.renote.reactions).length > 0) {
				const myRenoteReaction = await this.noteEntityService.populateMyReaction(note.renote, userId);
				if (this.isDisposed()) return;
				note = { ...note, renote: { ...note.renote, myReaction: myRenoteReaction } };
			}
		}

		if (this.minimize && this.canUseNoteJsonCache(note)) {
			const badgeRoles = this.iAmModerator ? await this.roleService.getUserBadgeRoles(note.userId, false) : undefined;
			if (this.isDisposed()) return;

			this.send('note', {
				id: note.id, myReaction: note.myReaction,
				poll: note.poll?.choices ? { choices: note.poll.choices } : undefined,
				reply: note.reply?.myReaction ? { myReaction: note.reply.myReaction } : undefined,
				renote: note.renote?.myReaction ? { myReaction: note.renote.myReaction } : undefined,
				...(badgeRoles?.length ? { user: { badgeRoles } } : {}),
			});
		} else if (note === sourceNote) {
			this.connection.sendSharedChannelMessage(this.id, 'note', note);
		} else {
			this.send('note', note);
		}
	}

	private isDisposed(): boolean {
		return this.disposed;
	}

	@bindThis
	public dispose() {
		if (this.isDisposed()) return;
		this.disposed = true;
		// Unsubscribe events
		this.subscriber.off(`userListStream:${this.listId}`, this.send);
		this.subscriber.off('notesStream', this.onNote);

		this.membershipTracker?.unsubscribe();
	}
}
