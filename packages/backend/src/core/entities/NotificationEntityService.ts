/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EntityNotFoundError, In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { FollowRequestsRepository, NotesRepository, MiUser, UsersRepository } from '@/models/_.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { MiGroupedNotification, MiNotification } from '@/models/Notification.js';
import type { MiNote } from '@/models/Note.js';
import type { Packed } from '@/misc/json-schema.js';
import { bindThis } from '@/decorators.js';
import { isNotNull } from '@/misc/is-not-null.js';
import { FilterUnionByProperty, groupedNotificationTypes } from '@/types.js';
import { CacheService } from '@/core/CacheService.js';
import { RoleEntityService } from './RoleEntityService.js';
import { ChatEntityService } from './ChatEntityService.js';
import type { OnModuleInit } from '@nestjs/common';
import type { UserEntityService } from './UserEntityService.js';
import type { NoteEntityService } from './NoteEntityService.js';
import type { ScheduledNoteEntityService } from './ScheduledNoteEntityService.js';
import type { NoteDraftEntityService } from './NoteDraftEntityService.js';

const NOTE_REQUIRED_NOTIFICATION_TYPES = new Set([
	'note',
	'mention',
	'reply',
	'renote',
	'renote:grouped',
	'quote',
	'reaction',
	'reaction:grouped',
	'pollEnded',
	'scheduledNotePosted',
] as (typeof groupedNotificationTypes[number])[]);

@Injectable()
export class NotificationEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private noteEntityService: NoteEntityService;
	private roleEntityService: RoleEntityService;
	private scheduledNoteEntityService: ScheduledNoteEntityService;
	private noteDraftEntityService: NoteDraftEntityService;
	private chatEntityService: ChatEntityService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.followRequestsRepository)
		private followRequestsRepository: FollowRequestsRepository,

		private cacheService: CacheService,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.noteEntityService = this.moduleRef.get('NoteEntityService');
		this.roleEntityService = this.moduleRef.get('RoleEntityService');
		this.scheduledNoteEntityService = this.moduleRef.get('ScheduledNoteEntityService');
		this.noteDraftEntityService = this.moduleRef.get('NoteDraftEntityService');
		this.chatEntityService = this.moduleRef.get('ChatEntityService');
	}

	/**
	 * 通知をパックする共通処理
	*/
	async #packInternal <T extends MiNotification | MiGroupedNotification> (
		src: T,
		meId: MiUser['id'],

		options: {
			checkValidNotifier?: boolean;
		},
		hint?: {
			packedNotes: Map<MiNote['id'], Packed<'Note'>>;
			packedUsers: Map<MiUser['id'], Packed<'UserLite'>>;
		},
	): Promise<Packed<'Notification'> | null> {
		const notification = src;

		if (options.checkValidNotifier !== false && !(await this.#isValidNotifier(notification, meId))) return null;

		const needsNote = NOTE_REQUIRED_NOTIFICATION_TYPES.has(notification.type) && 'noteId' in notification;
		const noteIfNeed = needsNote ? (
			hint?.packedNotes != null
				? hint.packedNotes.get(notification.noteId)
				: this.noteEntityService.pack(notification.noteId, { id: meId }, {
					detail: true,
					skipLanguageCheck: true,
					viewerDimension: null,
				})
		) : undefined;
		// if the note has been deleted, don't show this notification
		if (needsNote && !noteIfNeed) return null;

		const needsDraft = 'draftId' in notification;
		const draftIfNeed = needsDraft ? this.scheduledNoteEntityService.pack(notification.draftId, { id: meId }) : undefined;
		// if the draft has been deleted, don't show this notification
		if (needsDraft && !draftIfNeed) return null;

		const needsNoteDraft = notification.type === 'scheduledNotePostFailed';
		const noteDraftIfNeed = needsNoteDraft ? await this.noteDraftEntityService.pack(notification.noteDraftId, { id: meId }).catch(err => {
			if (err instanceof EntityNotFoundError) return null;
			throw err;
		}) : undefined;
		// 削除済みの下書きは通知に表示しない
		if (needsNoteDraft && !noteDraftIfNeed) return null;

		const needsUser = 'notifierId' in notification;
		const userIfNeed = needsUser ? (
			hint?.packedUsers != null
				? hint.packedUsers.get(notification.notifierId)
				: this.userEntityService.pack(notification.notifierId, { id: meId })
		) : undefined;
		// if the user has been deleted, don't show this notification
		if (needsUser && !userIfNeed) return null;

		//#region Grouped notifications
		if (notification.type === 'reaction:grouped') {
			const reactions = (await Promise.allSettled(notification.reactions.map(async reaction => {
				const user = hint?.packedUsers != null
					? hint.packedUsers.get(reaction.userId)!
					: await this.userEntityService.pack(reaction.userId, { id: meId });
				return {
					user,
					reaction: reaction.reaction,
				};
			})))
				.filter(result => result.status === 'fulfilled' && isNotNull(result.value.user))
				.map(result => (result as PromiseFulfilledResult<{ user: Packed<'User'>; reaction: string; }>).value);
			// if all users have been deleted, don't show this notification
			if (reactions.length === 0) {
				return null;
			}

			return await awaitAll({
				id: notification.id,
				createdAt: new Date(notification.createdAt).toISOString(),
				type: notification.type,
				note: noteIfNeed,
				draft: draftIfNeed,
				reactions,
			});
		} else if (notification.type === 'renote:grouped') {
			const users = (await Promise.allSettled(notification.userIds.map(userId => {
				return hint?.packedUsers != null
					? hint.packedUsers.get(userId)
					: this.userEntityService.pack(userId, { id: meId });
			})))
				.filter(result => result.status === 'fulfilled' && isNotNull(result.value))
				.map(result => (result as PromiseFulfilledResult<Packed<'User'>>).value);
			// if all users have been deleted, don't show this notification
			if (users.length === 0) {
				return null;
			}

			return await awaitAll({
				id: notification.id,
				createdAt: new Date(notification.createdAt).toISOString(),
				type: notification.type,
				note: noteIfNeed,
				draft: draftIfNeed,
				users,
			});
		}
		//#endregion

		const needsRole = notification.type === 'roleAssigned';
		const role = needsRole ? await this.roleEntityService.pack(notification.roleId, { id: meId }) : undefined;
		// if the role has been deleted, don't show this notification
		if (needsRole && !role) {
			return null;
		}

		const needsChatRoomInvitation = notification.type === 'chatRoomInvitationReceived';
		const chatRoomInvitation = needsChatRoomInvitation ? await this.chatEntityService.packRoomInvitation(notification.invitationId, { id: meId }).catch(() => null) : undefined;
		// if the invitation has been deleted, don't show this notification
		if (needsChatRoomInvitation && !chatRoomInvitation) {
			return null;
		}

		return await awaitAll({
			id: notification.id,
			createdAt: new Date(notification.createdAt).toISOString(),
			type: notification.type,
			userId: 'notifierId' in notification ? notification.notifierId : undefined,
			...(userIfNeed != null ? { user: userIfNeed } : {}),
			...(noteIfNeed != null ? { note: noteIfNeed } : {}),
			...(draftIfNeed != null ? { draft: draftIfNeed } : {}),
			...(noteDraftIfNeed != null ? { noteDraft: noteDraftIfNeed } : {}),
			...(notification.type === 'reaction' ? {
				reaction: notification.reaction,
			} : {}),
			...(notification.type === 'roleAssigned' ? {
				role: role,
			} : {}),
			...(notification.type === 'chatRoomInvitationReceived' ? {
				invitation: chatRoomInvitation,
			} : {}),
			...(notification.type === 'followRequestAccepted' ? {
				message: notification.message,
			} : {}),
			...(notification.type === 'achievementEarned' ? {
				achievement: notification.achievement,
			} : {}),
			...(notification.type === 'exportCompleted' ? {
				exportedEntity: notification.exportedEntity,
				fileId: notification.fileId,
			} : {}),
			...(notification.type === 'app' ? {
				body: notification.customBody,
				header: notification.customHeader,
				icon: notification.customIcon,
			} : {}),
			...(notification.type === 'sensitiveFlagAssigned' ? {
				fileId: notification.fileId,
			} : {}),
		});
	}

	async #packManyInternal <T extends MiNotification | MiGroupedNotification>	(
		notifications: T[],
		meId: MiUser['id'],
	): Promise<T[]> {
		if (notifications.length === 0) return [];

		const { validNotifications: filteredNotifications, notifiers } = await this.#filterValidNotifier(notifications, meId);

		const noteIds = filteredNotifications.map(x => 'noteId' in x ? x.noteId : null).filter(x => x != null);
		const notes = noteIds.length > 0 ? await this.notesRepository.find({
			where: { id: In(noteIds) },
			relations: {
				user: true,
				reply: {
					user: true,
				},
				renote: {
					user: true,
				},
			},
		}) : [];
		const packedNotesArray = await this.noteEntityService.packMany(notes, { id: meId }, {
			detail: true,
		});
		const packedNotes = new Map(packedNotesArray.map(p => [p.id, p]));

		let validNotifications = filteredNotifications.filter(x => !('noteId' in x) || packedNotes.has(x.noteId));

		const userIds = new Set(validNotifications.flatMap(notification => {
			if ('notifierId' in notification) return [notification.notifierId];
			if (notification.type === 'reaction:grouped') return notification.reactions.map(x => x.userId);
			if (notification.type === 'renote:grouped') return notification.userIds;
			return [];
		}));
		const missingUserIds = [...userIds].filter(id => !notifiers.has(id));
		const missingUsers = missingUserIds.length > 0 ? await this.usersRepository.find({
			where: { id: In(missingUserIds) },
		}) : [];
		const users = [...userIds].map(id => notifiers.get(id)).filter(isNotNull);
		const packedUsersArray = await this.userEntityService.packMany([...users, ...missingUsers], { id: meId });
		const packedUsers = new Map(packedUsersArray.map(p => [p.id, p]));

		// 既に解決されたフォローリクエストの通知を除外
		const followRequestNotifications = validNotifications.filter((x): x is FilterUnionByProperty<T, 'type', 'receiveFollowRequest'> => x.type === 'receiveFollowRequest');
		if (followRequestNotifications.length > 0) {
			const reqs = await this.followRequestsRepository.find({
				select: { followerId: true },
				where: { followeeId: meId, followerId: In([...new Set(followRequestNotifications.map(x => x.notifierId))]) },
			});
			const requestFollowerIds = new Set(reqs.map(r => r.followerId));
			validNotifications = validNotifications.filter(x => x.type !== 'receiveFollowRequest' || requestFollowerIds.has(x.notifierId));
		}

		const packPromises = validNotifications.map(x => {
			return this.pack(
				x,
				meId,
				{ checkValidNotifier: false },
				{ packedNotes, packedUsers },
			);
		});

		return (await Promise.allSettled(packPromises))
			.filter(result => result.status === 'fulfilled' && isNotNull(result.value))
			.map(result => (result as PromiseFulfilledResult<T>).value);
	}

	@bindThis
	public async pack(
		src: MiNotification | MiGroupedNotification,
		meId: MiUser['id'],

		options: {
			checkValidNotifier?: boolean;
		},
		hint?: {
			packedNotes: Map<MiNote['id'], Packed<'Note'>>;
			packedUsers: Map<MiUser['id'], Packed<'UserLite'>>;
		},
	): Promise<Packed<'Notification'> | null> {
		return await this.#packInternal(src, meId, options, hint);
	}

	@bindThis
	public async packMany(
		notifications: MiNotification[],
		meId: MiUser['id'],
	): Promise<MiNotification[]> {
		return await this.#packManyInternal(notifications, meId);
	}

	@bindThis
	public async packGroupedMany(
		notifications: MiGroupedNotification[],
		meId: MiUser['id'],
	): Promise<MiGroupedNotification[]> {
		return await this.#packManyInternal(notifications, meId);
	}

	/**
	 * notifierが存在するか、ミュートされていないか、サスペンドされていないかを確認するvalidator
	 */
	#validateNotifier <T extends MiNotification | MiGroupedNotification> (
		notification: T,
		userIdsWhoMeMuting: Set<MiUser['id']>,
		userMutedInstances: Set<string>,
		notifiers: ReadonlyMap<MiUser['id'], MiUser | undefined>,
	): boolean {
		if (!('notifierId' in notification)) return true;
		if (userIdsWhoMeMuting.has(notification.notifierId)) return false;

		const notifier = notifiers.get(notification.notifierId);

		if (notifier == null) return false;
		if (notifier.isSuspended) return false;
		if (notifier.host && userMutedInstances.has(notifier.host)) return false;

		return true;
	}

	/**
	 * notifierが存在するか、ミュートされていないか、サスペンドされていないかを実際に確認する
	 */
	async #isValidNotifier(
		notification: MiNotification | MiGroupedNotification,
		meId: MiUser['id'],
	): Promise<boolean> {
		const { validNotifications } = await this.#filterValidNotifier([notification], meId);
		return validNotifications.length === 1;
	}

	/**
	 * notifierが存在するか、ミュートされていないか、サスペンドされていないかを実際に複数確認する
	 */
	async #filterValidNotifier <T extends MiNotification | MiGroupedNotification> (
		notifications: T[],
		meId: MiUser['id'],
	): Promise<{ validNotifications: T[]; notifiers: Map<MiUser['id'], MiUser | undefined> }> {
		const [
			userIdsWhoMeMuting,
			userMutedInstances,
		] = (await Promise.allSettled([
			this.cacheService.userMutingsCache.fetch(meId),
			this.cacheService.userProfileCache.fetch(meId).then(p => new Set(p.mutedInstances)),
		])).map(result => result.status === 'fulfilled' ? result.value : new Set<string>());

		const notifierIds = [...new Set(notifications.flatMap(notification => 'notifierId' in notification ? [notification.notifierId] : []))];
		const users = notifierIds.length > 0 ? await this.usersRepository.find({
			where: { id: In(notifierIds) },
		}) : [];
		const notifiers = new Map<MiUser['id'], MiUser | undefined>(notifierIds.map(id => [id, undefined]));
		for (const user of users) notifiers.set(user.id, user);

		const validNotifications = (await Promise.allSettled(notifications.map(async (notification) => {
			const isValid = this.#validateNotifier(notification, userIdsWhoMeMuting, userMutedInstances, notifiers);
			return isValid ? notification : null;
		}))).filter(result => result.status === 'fulfilled' && isNotNull(result.value))
			.map(result => (result as PromiseFulfilledResult<T>).value);

		return { validNotifications, notifiers };
	}
}
