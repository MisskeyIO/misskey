/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { In } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import type {
	MiMeta,
	MiRole,
	MiRoleAssignment,
	RoleAssignmentsRepository,
	RolesRepository,
	UsersRepository,
	UserInlinePoliciesRepository,
	MiUserInlinePolicy,
} from '@/models/_.js';
import { getRedisPubSubMessages, type RedisPubSubMessage } from '@/misc/redis-pubsub.js';
import { MemoryKVCache, MemorySingleCache } from '@/misc/cache.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import type { MiUser } from '@/models/User.js';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { CacheService } from '@/core/CacheService.js';
import type { RoleCondFormulaValue } from '@/models/Role.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { IdService } from '@/core/IdService.js';
import { ModerationLogService } from '@/core/ModerationLogService.js';
import type { Packed } from '@/misc/json-schema.js';
import { FanoutTimelineService } from '@/core/FanoutTimelineService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { getDeliverTargetDimensions } from '@/misc/dimension.js';
import type { OnApplicationShutdown, OnModuleInit } from '@nestjs/common';

// misskey-js の rolePolicies と同期すべし
export type RolePolicies = {
	gtlAvailable: boolean;
	ltlAvailable: boolean;
	canPublicNote: boolean;
	canScheduleNote: boolean;
	scheduleNoteLimit: number;
	scheduleNoteMaxDays: number;
	canInitiateConversation: boolean;
	canCreateContent: boolean;
	canUpdateContent: boolean;
	canDeleteContent: boolean;
	canFollow: boolean;
	canPurgeAccount: boolean;
	canUpdateAvatar: boolean;
	canUpdateBanner: boolean;
	mentionLimit: number;
	canInvite: boolean;
	inviteLimit: number;
	inviteLimitCycle: number;
	inviteExpirationTime: number;
	canManageCustomEmojis: boolean;
	canManageAvatarDecorations: boolean;
	canSearchNotes: boolean;
	canSearchUsers: boolean;
	canUseTranslator: boolean;
	canUseDriveFileInSoundSettings: boolean;
	canUseReaction: boolean;
	canHideAds: boolean;
	canCreateChannel: boolean;
	driveCapacityMb: number;
	maxFileSizeMb: number;
	alwaysMarkNsfw: boolean;
	canUpdateBioMedia: boolean;
	skipNsfwDetection: boolean;
	pinLimit: number;
	antennaLimit: number;
	antennaNotesLimit: number;
	wordMuteLimit: number;
	webhookLimit: number;
	clipLimit: number;
	noteEachClipsLimit: number;
	userListLimit: number;
	userEachUserListsLimit: number;
	rateLimitFactor: number;
	avatarDecorationLimit: number;
	canImportAntennas: boolean;
	canImportBlocking: boolean;
	canImportFollowing: boolean;
	canImportMuting: boolean;
	canImportUserLists: boolean;
	mutualLinkSectionLimit: number;
	mutualLinkLimit: number;
	chatAvailability: 'available' | 'readonly' | 'unavailable';
	uploadableFileTypes: string[];
	noteDraftLimit: number;
	watermarkAvailable: boolean;
};

export const DEFAULT_POLICIES: RolePolicies = {
	gtlAvailable: true,
	ltlAvailable: true,
	canPublicNote: true,
	canScheduleNote: true,
	scheduleNoteLimit: 10,
	scheduleNoteMaxDays: 365,
	canInitiateConversation: true,
	canCreateContent: true,
	canUpdateContent: true,
	canDeleteContent: true,
	canFollow: true,
	canPurgeAccount: true,
	canUpdateAvatar: true,
	canUpdateBanner: true,
	mentionLimit: 20,
	canInvite: false,
	inviteLimit: 0,
	inviteLimitCycle: 60 * 24 * 7,
	inviteExpirationTime: 0,
	canManageCustomEmojis: false,
	canManageAvatarDecorations: false,
	canSearchNotes: false,
	canSearchUsers: true,
	canUseTranslator: true,
	canUseDriveFileInSoundSettings: false,
	canUseReaction: true,
	canHideAds: false,
	canCreateChannel: true,
	driveCapacityMb: 100,
	maxFileSizeMb: 30,
	alwaysMarkNsfw: false,
	canUpdateBioMedia: true,
	skipNsfwDetection: false,
	pinLimit: 5,
	antennaLimit: 5,
	antennaNotesLimit: 200,
	wordMuteLimit: 200,
	webhookLimit: 3,
	clipLimit: 10,
	noteEachClipsLimit: 200,
	userListLimit: 10,
	userEachUserListsLimit: 50,
	rateLimitFactor: 1,
	avatarDecorationLimit: 1,
	canImportAntennas: true,
	canImportBlocking: true,
	canImportFollowing: true,
	canImportMuting: true,
	canImportUserLists: true,
	mutualLinkSectionLimit: 1,
	mutualLinkLimit: 3,
	chatAvailability: 'available',
	uploadableFileTypes: [
		'text/*',
		'application/json',
		'image/*',
		'video/*',
		'audio/*',
	],
	noteDraftLimit: 10,
	watermarkAvailable: true,
};

type RoleAssignmentsByUser = Map<MiUser['id'], MiRoleAssignment[]>;
type RoleAssignmentChange = MiRoleAssignment | Pick<MiRoleAssignment, 'expiresAt' | 'memo'> | null;

@Injectable()
export class RoleService implements OnApplicationShutdown, OnModuleInit {
	private rolesCache: MemorySingleCache<MiRole[]>;
	private roleAssignmentByUserIdCache: MemoryKVCache<MiRoleAssignment[]>;
	private readonly pendingRoleAssignments = new Map<MiUser['id'], {
		result: Promise<RoleAssignmentsByUser>;
		isBatch: boolean;
		changes?: Map<MiRoleAssignment['id'], RoleAssignmentChange>;
	}>();
	private inlinePoliciesByUserIdCache: MemoryKVCache<MiUserInlinePolicy[]>;
	private notificationService: NotificationService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redisForTimelines)
		private redisForTimelines: Redis.Redis,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.rolesRepository)
		private rolesRepository: RolesRepository,

		@Inject(DI.roleAssignmentsRepository)
		private roleAssignmentsRepository: RoleAssignmentsRepository,

		@Inject(DI.userInlinePoliciesRepository)
		private userInlinePoliciesRepository: UserInlinePoliciesRepository,

		private cacheService: CacheService,
		private userEntityService: UserEntityService,
		private globalEventService: GlobalEventService,
		private idService: IdService,
		private moderationLogService: ModerationLogService,
		private fanoutTimelineService: FanoutTimelineService,
	) {
		this.rolesCache = new MemorySingleCache<MiRole[]>(1000 * 60 * 60); // 1h
		this.roleAssignmentByUserIdCache = new MemoryKVCache<MiRoleAssignment[]>(1000 * 60 * 5, 20_000); // 5m
		this.inlinePoliciesByUserIdCache = new MemoryKVCache<MiUserInlinePolicy[]>(1000 * 60 * 5, 20_000); // 5m

		getRedisPubSubMessages(this.redisForSub).on('message', this.onMessage);
	}

	async onModuleInit() {
		this.notificationService = this.moduleRef.get(NotificationService.name);
	}

	@bindThis
	private async onMessage(obj: RedisPubSubMessage): Promise<void> {
		if (obj.channel === 'internal') {
			const { type, body } = obj.message as GlobalEvents['internal']['payload'];
			switch (type) {
				case 'roleCreated': {
					const cached = this.rolesCache.get();
					if (cached) {
						cached.push({
							...body,
							createdAt: new Date(body.createdAt),
							updatedAt: new Date(body.updatedAt),
							lastUsedAt: new Date(body.lastUsedAt),
						});
					}
					break;
				}
				case 'roleUpdated': {
					const cached = this.rolesCache.get();
					if (cached) {
						const i = cached.findIndex(x => x.id === body.id);
						if (i > -1) {
							cached[i] = {
								...body,
								createdAt: new Date(body.createdAt),
								updatedAt: new Date(body.updatedAt),
								lastUsedAt: new Date(body.lastUsedAt),
							};
						}
					}
					break;
				}
				case 'roleDeleted': {
					const cached = this.rolesCache.get();
					if (cached) {
						this.rolesCache.set(cached.filter(x => x.id !== body.id));
					}
					break;
				}
				case 'userRoleAssigned':
				case 'userRoleAssignmentUpdated':
				case 'userRoleUnassigned': {
					const cached = this.roleAssignmentByUserIdCache.get(body.userId);
					const pending = this.pendingRoleAssignments.get(body.userId);
					if (!cached && !pending) break;
					let assignment: RoleAssignmentChange = null;
					if (type === 'userRoleAssigned') {
						assignment = {
							...body,
							createdAt: new Date(body.createdAt),
							expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
							user: null,
							role: null,
						};
					} else if (type === 'userRoleAssignmentUpdated') {
						// 取得中に受け取った付与は引き継ぎ、解除された割当は復活させない。
						const previous = cached ? undefined : pending?.changes?.get(body.id);
						if (previous === null) break;
						assignment = { ...previous, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null, memo: body.memo };
					}
					if (cached) {
						this.applyAssignmentChange(cached, body.id, assignment);
						if (assignment == null) this.roleAssignmentByUserIdCache.set(body.userId, cached);
					} else if (pending) {
						// 取得中に届いた通知は割当ごとに最後の状態だけを反映する。
						(pending.changes ??= new Map()).set(body.id, assignment);
					}
					break;
				}
				case 'userInlinePoliciesUpdated': {
					this.inlinePoliciesByUserIdCache.delete(body.userId);
					break;
				}
				default:
					break;
			}
		}
	}

	@bindThis
	private evalCond(user: MiUser, roles: MiRole[], value: RoleCondFormulaValue): boolean {
		try {
			switch (value.type) {
				// ～かつ～
				case 'and': {
					return value.values.every(v => this.evalCond(user, roles, v));
				}
				// ～または～
				case 'or': {
					return value.values.some(v => this.evalCond(user, roles, v));
				}
				// ～ではない
				case 'not': {
					return !this.evalCond(user, roles, value.value);
				}
				// マニュアルロールがアサインされている
				case 'roleAssignedTo': {
					return roles.some(r => r.id === value.roleId);
				}
				// ローカルユーザのみ
				case 'isLocal': {
					return this.userEntityService.isLocalUser(user);
				}
				// リモートユーザのみ
				case 'isRemote': {
					return this.userEntityService.isRemoteUser(user);
				}
				// サスペンド済みユーザである
				case 'isSuspended': {
					return user.isSuspended;
				}
				// 鍵アカウントユーザである
				case 'isLocked': {
					return user.isLocked;
				}
				// botユーザである
				case 'isBot': {
					return user.isBot;
				}
				// 猫である
				case 'isCat': {
					return user.isCat;
				}
				// 「ユーザを見つけやすくする」が有効なアカウント
				case 'isExplorable': {
					return user.isExplorable;
				}
				// ユーザが作成されてから指定期間経過した
				case 'createdLessThan': {
					return this.idService.parse(user.id).date.getTime() > (Date.now() - (value.sec * 1000));
				}
				// ユーザが作成されてから指定期間経っていない
				case 'createdMoreThan': {
					return this.idService.parse(user.id).date.getTime() < (Date.now() - (value.sec * 1000));
				}
				// フォロワー数が指定値以下
				case 'followersLessThanOrEq': {
					return user.followersCount <= value.value;
				}
				// フォロワー数が指定値以上
				case 'followersMoreThanOrEq': {
					return user.followersCount >= value.value;
				}
				// フォロー数が指定値以下
				case 'followingLessThanOrEq': {
					return user.followingCount <= value.value;
				}
				// フォロー数が指定値以上
				case 'followingMoreThanOrEq': {
					return user.followingCount >= value.value;
				}
				// ノート数が指定値以下
				case 'notesLessThanOrEq': {
					return user.notesCount <= value.value;
				}
				// ノート数が指定値以上
				case 'notesMoreThanOrEq': {
					return user.notesCount >= value.value;
				}
				default:
					return false;
			}
		} catch (_) {
			// TODO: log error
			return false;
		}
	}

	@bindThis
	public async getRoles() {
		const roles = await this.rolesCache.fetch(() => this.rolesRepository.findBy({}));
		return roles;
	}

	private applyAssignmentChange(assignments: MiRoleAssignment[], id: MiRoleAssignment['id'], assignment: RoleAssignmentChange) {
		const index = assignments.findIndex(a => a.id === id);
		if (assignment == null) {
			if (index !== -1) assignments.splice(index, 1);
		} else if (index !== -1) {
			assignments[index] = { ...assignments[index], ...assignment };
		} else if ('roleId' in assignment) {
			assignments.push(assignment);
		}
	}

	private loadRoleAssignments(userIds: MiUser['id'] | MiUser['id'][]) {
		const isBatch = Array.isArray(userIds);
		const ids = isBatch ? userIds : [userIds];
		const userId = isBatch ? In(userIds) : userIds;
		// 個別・一括のどちらからでも同じ取得を待てるよう、問い合わせの開始前に全員分を登録する。
		const result = Promise.resolve().then(async () => {
			const rows = await this.roleAssignmentsRepository.findBy({ userId });
			const byUser = Map.groupBy(rows, row => row.userId);
			for (const id of ids) {
				const assignments = byUser.get(id) ?? [];
				const changes = this.pendingRoleAssignments.get(id)?.changes;
				if (changes) {
					for (const [assignmentId, assignment] of changes) this.applyAssignmentChange(assignments, assignmentId, assignment);
				}
				byUser.set(id, assignments);
				this.roleAssignmentByUserIdCache.set(id, assignments);
			}
			return byUser;
		}).finally(() => {
			for (const id of ids) this.pendingRoleAssignments.delete(id);
		});
		for (const id of ids) this.pendingRoleAssignments.set(id, { result, isBatch });
		return result;
	}

	private async fetchUserAssignments(userId: MiUser['id']) {
		const pending = this.pendingRoleAssignments.get(userId);
		let byUser: RoleAssignmentsByUser;
		try {
			byUser = await (pending?.result ?? this.loadRoleAssignments(userId));
		} catch (error) {
			if (!pending?.isBatch) throw error;
			// 一括取得に合流していた個別取得だけが一度再試行する。先に始まった再取得も共有する。
			const cached = this.roleAssignmentByUserIdCache.get(userId);
			if (cached) return cached;
			byUser = await (this.pendingRoleAssignments.get(userId)?.result ?? this.loadRoleAssignments(userId));
		}
		return byUser.get(userId) ?? [];
	}

	@bindThis
	public async getUserAssigns(userId: MiUser['id']) {
		const assigns = this.roleAssignmentByUserIdCache.get(userId) ?? await this.fetchUserAssignments(userId);
		const now = Date.now();
		// 期限切れのロールを除外
		return assigns.filter(a => a.expiresAt == null || (a.expiresAt.getTime() > now));
	}

	// Populate the same cache as getUserAssigns. Expiry and badge visibility are checked at read time.
	@bindThis
	public async prefetchBadgeRoles(userIds: MiUser['id'][]) {
		if (userIds.length === 0) return;
		const missing: MiUser['id'][] = [];
		const pending = new Set<Promise<RoleAssignmentsByUser>>();
		for (const id of new Set(userIds)) {
			if (this.roleAssignmentByUserIdCache.get(id)) continue;
			const load = this.pendingRoleAssignments.get(id);
			if (load) pending.add(load.result);
			else missing.push(id);
		}
		if (missing.length > 0) pending.add(this.loadRoleAssignments(missing));
		await Promise.all([this.getRoles(), ...pending]);
	}

	@bindThis
	public getUserInlinePolicies(userId: MiUser['id']): Promise<MiUserInlinePolicy[]> {
		return this.inlinePoliciesByUserIdCache.fetch(userId, () => this.userInlinePoliciesRepository.findBy({ userId }));
	}

	@bindThis
	public async getUserRoles(userId: MiUser['id']) {
		const roles = await this.rolesCache.fetch(() => this.rolesRepository.findBy({}));
		const assigns = await this.getUserAssigns(userId);
		const assignedIds = new Set(assigns.map(x => x.roleId));
		const assignedRoles = roles.filter(r => assignedIds.has(r.id));
		const user = roles.some(r => r.target === 'conditional') ? await this.cacheService.findUserById(userId) : null;
		const matchedCondRoles = roles.filter(r => user !== null && r.target === 'conditional' && this.evalCond(user, assignedRoles, r.condFormula));
		return [...assignedRoles, ...matchedCondRoles];
	}

	/**
	 * 指定ユーザーのバッジロール一覧取得
	 */
	@bindThis
	public async getUserBadgeRoles(userId: MiUser['id'], publicOnly: boolean) {
		const assigns = await this.getUserAssigns(userId);
		const roles = await this.getRoles();
		const assignedIds = new Set(assigns.map(x => x.roleId));
		const assignedRoles = roles.filter(r => assignedIds.has(r.id));
		const assignedBadgeRoles = assignedRoles.filter(r => r.asBadge);
		const badgeCondRoles = roles.filter(r => r.asBadge && (r.target === 'conditional'));
		if (badgeCondRoles.length > 0) {
			const user = await this.cacheService.findUserById(userId);
			const matchedBadgeCondRoles = badgeCondRoles.filter(r => this.evalCond(user, assignedRoles, r.condFormula));
			return this.sortAndMapBadgeRoles([...assignedBadgeRoles, ...matchedBadgeCondRoles], publicOnly);
		} else {
			return this.sortAndMapBadgeRoles(assignedBadgeRoles, publicOnly);
		}
	}

	@bindThis
	private sortAndMapBadgeRoles(roles: MiRole[], publicOnly: boolean) {
		return roles
			.filter((r) => r.isPublic || !publicOnly)
			.sort((a, b) => b.displayOrder - a.displayOrder)
			.map((r) => ({
				name: r.name,
				iconUrl: r.iconUrl,
				displayOrder: r.displayOrder,
				behavior: r.badgeBehavior ?? undefined,
			}));
	}

	@bindThis
	public async getUserPolicies(userId: MiUser['id'] | null): Promise<RolePolicies> {
		const basePolicies = { ...DEFAULT_POLICIES, ...this.meta.policies };

		if (userId == null) return basePolicies;

		const roles = await this.getUserRoles(userId);
		const inlinePolicies = (await this.getUserInlinePolicies(userId)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

		function calc<T extends keyof RolePolicies>(name: T, aggregate: (values: RolePolicies[T][]) => RolePolicies[T]) {
			if (roles.length === 0) return aggregate([basePolicies[name]]);

			const policies = roles.map(role => role.policies[name] ?? { priority: 0, useDefault: true });

			const p2 = policies.filter(policy => policy.priority === 2);
			if (p2.length > 0) return aggregate(p2.map(policy => policy.useDefault ? basePolicies[name] : policy.value));

			const p1 = policies.filter(policy => policy.priority === 1);
			if (p1.length > 0) return aggregate(p1.map(policy => policy.useDefault ? basePolicies[name] : policy.value));

			return aggregate(policies.map(policy => policy.useDefault ? basePolicies[name] : policy.value));
		}

		function aggregateChatAvailability(vs: RolePolicies['chatAvailability'][]) {
			if (vs.some(v => v === 'available')) return 'available';
			if (vs.some(v => v === 'readonly')) return 'readonly';
			return 'unavailable';
		}

		const serverMaxFileSizeMb = Math.floor(this.config.maxFileSize / (1024 * 1024));
		const aggregated = {
			gtlAvailable: calc('gtlAvailable', vs => vs.some(v => v === true)),
			ltlAvailable: calc('ltlAvailable', vs => vs.some(v => v === true)),
			canPublicNote: calc('canPublicNote', vs => vs.some(v => v === true)),
			canScheduleNote: calc('canScheduleNote', vs => vs.some(v => v === true)),
			scheduleNoteLimit: calc('scheduleNoteLimit', vs => Math.max(...vs)),
			scheduleNoteMaxDays: calc('scheduleNoteMaxDays', vs => Math.max(...vs)),
			canInitiateConversation: calc('canInitiateConversation', vs => vs.some(v => v === true)),
			canCreateContent: calc('canCreateContent', vs => vs.some(v => v === true)),
			canUpdateContent: calc('canUpdateContent', vs => vs.some(v => v === true)),
			canDeleteContent: calc('canDeleteContent', vs => vs.some(v => v === true)),
			canFollow: calc('canFollow', vs => vs.some(v => v === true)),
			canPurgeAccount: calc('canPurgeAccount', vs => vs.some(v => v === true)),
			canUpdateAvatar: calc('canUpdateAvatar', vs => vs.some(v => v === true)),
			canUpdateBanner: calc('canUpdateBanner', vs => vs.some(v => v === true)),
			mentionLimit: calc('mentionLimit', vs => Math.max(...vs)),
			canInvite: calc('canInvite', vs => vs.some(v => v === true)),
			inviteLimit: calc('inviteLimit', vs => Math.max(...vs)),
			inviteLimitCycle: calc('inviteLimitCycle', vs => Math.max(...vs)),
			inviteExpirationTime: calc('inviteExpirationTime', vs => Math.max(...vs)),
			canManageCustomEmojis: calc('canManageCustomEmojis', vs => vs.some(v => v === true)),
			canManageAvatarDecorations: calc('canManageAvatarDecorations', vs => vs.some(v => v === true)),
			canSearchNotes: calc('canSearchNotes', vs => vs.some(v => v === true)),
			canSearchUsers: calc('canSearchUsers', vs => vs.some(v => v === true)),
			canUseTranslator: calc('canUseTranslator', vs => vs.some(v => v === true)),
			canUseDriveFileInSoundSettings: calc('canUseDriveFileInSoundSettings', vs => vs.some(v => v === true)),
			canUseReaction: calc('canUseReaction', vs => vs.some(v => v === true)),
			canHideAds: calc('canHideAds', vs => vs.some(v => v === true)),
			canCreateChannel: calc('canCreateChannel', vs => vs.some(v => v === true)),
			driveCapacityMb: calc('driveCapacityMb', vs => Math.max(...vs)),
			maxFileSizeMb: calc('maxFileSizeMb', vs => Math.max(...vs)),
			alwaysMarkNsfw: calc('alwaysMarkNsfw', vs => vs.some(v => v === true)),
			skipNsfwDetection: calc('skipNsfwDetection', vs => vs.some(v => v === true)),
			canUpdateBioMedia: calc('canUpdateBioMedia', vs => vs.some(v => v === true)),
			pinLimit: calc('pinLimit', vs => Math.max(...vs)),
			antennaLimit: calc('antennaLimit', vs => Math.max(...vs)),
			antennaNotesLimit: calc('antennaNotesLimit', vs => Math.max(...vs)),
			wordMuteLimit: calc('wordMuteLimit', vs => Math.max(...vs)),
			webhookLimit: calc('webhookLimit', vs => Math.max(...vs)),
			clipLimit: calc('clipLimit', vs => Math.max(...vs)),
			noteEachClipsLimit: calc('noteEachClipsLimit', vs => Math.max(...vs)),
			userListLimit: calc('userListLimit', vs => Math.max(...vs)),
			userEachUserListsLimit: calc('userEachUserListsLimit', vs => Math.max(...vs)),
			rateLimitFactor: calc('rateLimitFactor', vs => Math.max(...vs)),
			avatarDecorationLimit: calc('avatarDecorationLimit', vs => Math.max(...vs)),
			mutualLinkSectionLimit: calc('mutualLinkSectionLimit', vs => Math.max(...vs)),
			mutualLinkLimit: calc('mutualLinkLimit', vs => Math.max(...vs)),
			canImportAntennas: calc('canImportAntennas', vs => vs.some(v => v === true)),
			canImportBlocking: calc('canImportBlocking', vs => vs.some(v => v === true)),
			canImportFollowing: calc('canImportFollowing', vs => vs.some(v => v === true)),
			canImportMuting: calc('canImportMuting', vs => vs.some(v => v === true)),
			canImportUserLists: calc('canImportUserLists', vs => vs.some(v => v === true)),
			chatAvailability: calc('chatAvailability', aggregateChatAvailability),
			uploadableFileTypes: calc('uploadableFileTypes', vs => {
				const set = new Set<string>();
				for (const v of vs) {
					for (const type of v) {
						if (type.trim() === '') continue;
						set.add(type.trim());
					}
				}
				return [...set];
			}),
			noteDraftLimit: calc('noteDraftLimit', vs => Math.max(...vs)),
			watermarkAvailable: calc('watermarkAvailable', vs => vs.some(v => v === true)),
		};

		const policies = this.applyInlinePolicies(aggregated, inlinePolicies);
		policies.maxFileSizeMb = Math.min(serverMaxFileSizeMb, policies.maxFileSizeMb);
		return policies;
	}

	@bindThis
	private applyInlinePolicies(current: RolePolicies, inlinePolicies: MiUserInlinePolicy[]): RolePolicies {
		if (inlinePolicies.length === 0) return current;
		const updated = { ...current };

		for (const inline of inlinePolicies) {
			const policyName = inline.policy as keyof RolePolicies;
			if (!(policyName in updated)) continue;

			if (inline.operation === 'increment') {
				const delta = Number(inline.value ?? 0);
				if (Number.isFinite(delta) && typeof updated[policyName] === 'number') {
					(updated[policyName] as number) += delta;
				}
				continue;
			}

			const currentType = typeof updated[policyName];
			const value = inline.value as typeof inline.value | undefined;
			if (value === undefined || (value !== null && currentType !== typeof value)) continue;

			// @ts-expect-error overwrite to configured value
			updated[policyName] = value;
		}

		return updated;
	}

	@bindThis
	public clearInlinePolicyCache(userId: MiUser['id']) {
		this.inlinePoliciesByUserIdCache.delete(userId);
	}

	@bindThis
	public async isModerator(user: { id: MiUser['id'] } | null): Promise<boolean> {
		if (user == null) return false;
		return (this.meta.rootUserId === user.id) || (await this.getUserRoles(user.id)).some(r => r.isModerator || r.isAdministrator);
	}

	@bindThis
	public async isAdministrator(user: { id: MiUser['id'] } | null): Promise<boolean> {
		if (user == null) return false;
		return (this.meta.rootUserId === user.id) || (await this.getUserRoles(user.id)).some(r => r.isAdministrator);
	}

	@bindThis
	public async isExplorable(role: { id: MiRole['id'] } | null): Promise<boolean> {
		if (role == null) return false;
		const check = await this.rolesRepository.findOneBy({ id: role.id });
		if (check == null) return false;
		return check.isExplorable;
	}

	/**
	 * モデレーター権限のロールが割り当てられているユーザID一覧を取得する.
	 *
	 * @param opts.includeAdmins 管理者権限も含めるか(デフォルト: true)
	 * @param opts.includeRoot rootユーザも含めるか(デフォルト: false)
	 * @param opts.excludeExpire 期限切れのロールを除外するか(デフォルト: false)
	 */
	@bindThis
	public async getModeratorIds(opts?: {
		includeAdmins?: boolean,
		includeRoot?: boolean,
		excludeExpire?: boolean,
	}): Promise<MiUser['id'][]> {
		const includeAdmins = opts?.includeAdmins ?? true;
		const includeRoot = opts?.includeRoot ?? false;
		const excludeExpire = opts?.excludeExpire ?? false;

		const roles = await this.rolesCache.fetch(() => this.rolesRepository.findBy({}));
		const moderatorRoles = includeAdmins
			? roles.filter(r => r.isModerator || r.isAdministrator)
			: roles.filter(r => r.isModerator);

		const assigns = moderatorRoles.length > 0
			? await this.roleAssignmentsRepository.findBy({ roleId: In(moderatorRoles.map(r => r.id)) })
			: [];

		// Setを経由して重複を除去（ユーザIDは重複する可能性があるので）
		const now = Date.now();
		const resultSet = new Set(
			assigns
				.filter(it =>
					(excludeExpire)
						? (it.expiresAt == null || it.expiresAt.getTime() > now)
						: true,
				)
				.map(a => a.userId),
		);

		if (includeRoot && this.meta.rootUserId) {
			resultSet.add(this.meta.rootUserId);
		}

		return [...resultSet].sort((x, y) => x.localeCompare(y));
	}

	@bindThis
	public async getModerators(opts?: {
		includeAdmins?: boolean,
		includeRoot?: boolean,
		excludeExpire?: boolean,
	}): Promise<MiUser[]> {
		const ids = await this.getModeratorIds(opts);
		return ids.length > 0
			? await this.usersRepository.findBy({
				id: In(ids),
			})
			: [];
	}

	@bindThis
	public async getAdministratorIds(): Promise<MiUser['id'][]> {
		const roles = await this.rolesCache.fetch(() => this.rolesRepository.findBy({}));
		const administratorRoles = roles.filter(r => r.isAdministrator);
		const assigns = administratorRoles.length > 0 ? await this.roleAssignmentsRepository.findBy({
			roleId: In(administratorRoles.map(r => r.id)),
		}) : [];
		// TODO: isRootなアカウントも含める
		// Setを経由して重複を除去（ユーザIDは重複する可能性があるので）
		return [...new Set(assigns.map(a => a.userId))].sort((x, y) => x.localeCompare(y));
	}

	@bindThis
	public async getAdministrators(): Promise<MiUser[]> {
		const ids = await this.getAdministratorIds();
		const users = ids.length > 0 ? await this.usersRepository.findBy({
			id: In(ids),
		}) : [];
		return users;
	}

	@bindThis
	public async assign(userId: MiUser['id'], roleId: MiRole['id'], memo: string | null = null, expiresAt: Date | null = null, moderator?: MiUser): Promise<void> {
		const now = Date.now();

		const role = await this.rolesRepository.findOneByOrFail({ id: roleId });

		const existing = await this.roleAssignmentsRepository.findOneBy({
			roleId: roleId,
			userId: userId,
		});

		let created: MiRoleAssignment | undefined;
		if (!existing) {
			created = await this.roleAssignmentsRepository.insertOne({
				id: this.idService.gen(now),
				expiresAt: expiresAt,
				roleId: roleId,
				userId: userId,
				memo: memo,
			});
		} else if (existing.expiresAt?.getTime() !== expiresAt?.getTime() || existing.memo !== memo) {
			const result = await this.roleAssignmentsRepository.update(existing.id, {
				expiresAt: expiresAt,
				memo: memo,
			});

			if (existing.expiresAt && (existing.expiresAt.getTime() < now)) {
				created = await this.roleAssignmentsRepository.findOneByOrFail({ id: existing.id });
			} else if (result.affected === 1) {
				// 旧プロセスは userRoleAssigned を常に追加するので、有効な割当の変更は別イベントで送る。
				this.globalEventService.publishInternalEvent('userRoleAssignmentUpdated', { id: existing.id, userId, expiresAt, memo });
			}
		} else {
			throw new IdentifiableError('67d8689c-25c6-435f-8ced-631e4b81fce1', 'User is already assigned to this role.');
		}

		this.rolesRepository.update(roleId, {
			lastUsedAt: new Date(),
		});

		const user = await this.usersRepository.findOneByOrFail({ id: userId });

		if (created) {
			this.globalEventService.publishInternalEvent('userRoleAssigned', created);

			if (role.isPublic && user.host === null) {
				this.notificationService.createNotification(userId, 'roleAssigned', {
					roleId: roleId,
				});
			}
		}

		if (moderator) {
			this.moderationLogService.log(moderator, 'assignRole', {
				roleId: roleId,
				roleName: role.name,
				userId: userId,
				userUsername: user.username,
				userHost: user.host,
				expiresAt: expiresAt ? expiresAt.toISOString() : null,
				memo: memo,
			});
		}
	}

	@bindThis
	public async unassign(userId: MiUser['id'], roleId: MiRole['id'], moderator?: MiUser): Promise<void> {
		const now = new Date();

		let existing = await this.roleAssignmentsRepository.findOneBy({ roleId, userId });
		if (existing?.expiresAt && (existing.expiresAt.getTime() < now.getTime())) {
			await this.roleAssignmentsRepository.delete({
				roleId: roleId,
				userId: userId,
			});
			existing = null;
		}

		if (!existing) {
			throw new IdentifiableError('b9060ac7-5c94-4da4-9f55-2047c953df44', 'User was not assigned to this role.');
		}

		await this.roleAssignmentsRepository.delete(existing.id);

		this.rolesRepository.update(roleId, {
			lastUsedAt: now,
		});

		this.globalEventService.publishInternalEvent('userRoleUnassigned', existing);

		if (moderator) {
			const [user, role] = await Promise.all([
				this.usersRepository.findOneByOrFail({ id: userId }),
				this.rolesRepository.findOneByOrFail({ id: roleId }),
			]);
			this.moderationLogService.log(moderator, 'unassignRole', {
				roleId: roleId,
				roleName: role.name,
				userId: userId,
				userUsername: user.username,
				userHost: user.host,
				memo: existing.memo,
			});
		}
	}

	@bindThis
	public async addNoteToRoleTimeline(note: Packed<'Note'>): Promise<void> {
		const roles = await this.getUserRoles(note.userId);

		const redisPipeline = this.redisForTimelines.pipeline();
		const dimensionTargets = await getDeliverTargetDimensions(
			note,
			(noteId) => this.cacheService.noteDimensionCache.get(noteId),
		);

		for (const role of roles) {
			for (const dimension of dimensionTargets) {
				if (dimension > 0) this.fanoutTimelineService.pushDimension(`roleTimeline:${role.id}`, note.id, dimension, redisPipeline);
				else this.fanoutTimelineService.push(`roleTimeline:${role.id}`, note.id, 1000, redisPipeline);
			}
			this.globalEventService.publishRoleTimelineStream(role.id, 'note', note);
		}

		redisPipeline.exec();
	}

	@bindThis
	public async create(values: Partial<MiRole>, moderator?: MiUser): Promise<MiRole> {
		const date = new Date();
		const created = await this.rolesRepository.insertOne({
			id: this.idService.gen(date.getTime()),
			updatedAt: date,
			lastUsedAt: date,
			name: values.name,
			description: values.description,
			color: values.color,
			iconUrl: values.iconUrl,
			target: values.target,
			condFormula: values.condFormula,
			isPublic: values.isPublic,
			isAdministrator: values.isAdministrator,
			isModerator: values.isModerator,
			isExplorable: values.isExplorable,
			asBadge: values.asBadge,
			badgeBehavior: values.badgeBehavior,
			preserveAssignmentOnMoveAccount: values.preserveAssignmentOnMoveAccount,
			canEditMembersByModerator: values.canEditMembersByModerator,
			displayOrder: values.displayOrder,
			policies: values.policies,
		});

		this.globalEventService.publishInternalEvent('roleCreated', created);

		if (moderator) {
			this.moderationLogService.log(moderator, 'createRole', {
				roleId: created.id,
				role: created,
			});
		}

		return created;
	}

	@bindThis
	public async update(role: MiRole, params: Partial<MiRole>, moderator?: MiUser): Promise<void> {
		const date = new Date();
		await this.rolesRepository.update(role.id, {
			updatedAt: date,
			...params,
		});

		const updated = await this.rolesRepository.findOneByOrFail({ id: role.id });
		this.globalEventService.publishInternalEvent('roleUpdated', updated);

		if (moderator) {
			this.moderationLogService.log(moderator, 'updateRole', {
				roleId: role.id,
				before: role,
				after: updated,
			});
		}
	}

	@bindThis
	public async delete(role: MiRole, moderator?: MiUser): Promise<void> {
		await this.rolesRepository.delete({ id: role.id });
		this.globalEventService.publishInternalEvent('roleDeleted', role);

		if (moderator) {
			this.moderationLogService.log(moderator, 'deleteRole', {
				roleId: role.id,
				role: role,
			});
		}
	}

	@bindThis
	public dispose(): void {
		getRedisPubSubMessages(this.redisForSub).off('message', this.onMessage);
		this.roleAssignmentByUserIdCache.dispose();
		this.inlinePoliciesByUserIdCache.dispose();
	}

	@bindThis
	public onApplicationShutdown(_signal?: string | undefined): void {
		this.dispose();
	}
}
