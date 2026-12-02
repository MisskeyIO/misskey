/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { In } from 'typeorm';
import { getRedisPubSubMessages, type RedisPubSubMessage } from '@/misc/redis-pubsub.js';
import { FanoutTimelineService } from '@/core/FanoutTimelineService.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { bindThis } from '@/decorators.js';
import { DI } from '@/di-symbols.js';
import * as Acct from '@/misc/acct.js';
import type { Packed } from '@/misc/json-schema.js';
import type { AntennasRepository, UserListMembershipsRepository } from '@/models/_.js';
import type { MiAntenna } from '@/models/Antenna.js';
import type { MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';
import { RolePolicies, RoleService } from '@/core/RoleService.js';
import { CacheService } from './CacheService.js';
import type { OnApplicationShutdown } from '@nestjs/common';

type AntennaNote = MiNote | Packed<'Note'>;
type AntennaNoteUser = { id: MiUser['id']; username: string; host: string | null; isBot: boolean; };

type AntennaMatchSettings = {
	keywords: string[][];
	keywordsLower?: string[][];
	excludeKeywords: string[][];
	excludeKeywordsLower?: string[][];
	userAcctsSet?: Set<string>;
};

type AntennaNoteMatchContext = {
	noteFullApAccountLower: string;
	noteText: string;
	noteTextLower?: string;
};

@Injectable()
export class AntennaService implements OnApplicationShutdown {
	private antennasFetched: boolean;
	private antennas: MiAntenna[];
	private readonly antennaMatchSettings = new WeakMap<MiAntenna, AntennaMatchSettings>();

	constructor(
		@Inject(DI.redisForTimelines)
		private redisForTimelines: Redis.Redis,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		@Inject(DI.antennasRepository)
		private antennasRepository: AntennasRepository,

		@Inject(DI.userListMembershipsRepository)
		private userListMembershipsRepository: UserListMembershipsRepository,

		private cacheService: CacheService,
		private utilityService: UtilityService,
		private globalEventService: GlobalEventService,
		private fanoutTimelineService: FanoutTimelineService,
		private roleService: RoleService,
	) {
		this.antennasFetched = false;
		this.antennas = [];

		getRedisPubSubMessages(this.redisForSub).on('message', this.onRedisMessage);
	}

	@bindThis
	private onRedisMessage(obj: RedisPubSubMessage): void {
		if (obj.channel === 'internal') {
			const { type, body } = obj.message as GlobalEvents['internal']['payload'];
			switch (type) {
				case 'antennaCreated':
				case 'antennaUpdated': {
					const antenna = { // TODO: このあたりのデシリアライズ処理は各modelファイル内に関数としてexportしたい
						...body,
						createdAt: new Date(body.createdAt),
						lastUsedAt: new Date(body.lastUsedAt),
						user: null, // joinなカラムは通常取ってこないので
						userList: null, // joinなカラムは通常取ってこないので
					};
					this.antennaMatchSettings.set(antenna, this.compileMatchSettings(antenna));
					const idx = type === 'antennaUpdated' ? this.antennas.findIndex(a => a.id === body.id) : -1;
					if (idx >= 0) {
						this.antennas[idx] = antenna;
					} else {
						// サーバ起動時にactiveじゃなかった場合、リストに持っていないので追加する必要あり
						this.antennas.push(antenna);
					}
					break;
				}
				case 'antennaDeleted':
					this.antennas = this.antennas.filter(a => a.id !== body.id);
					break;
				default:
					break;
			}
		}
	}

	@bindThis
	public async addNoteToAntennas(note: MiNote, noteUser: AntennaNoteUser): Promise<void> {
		const antennas = await this.getAntennas();
		const context = this.getNoteMatchContext(note, noteUser);
		const candidates: (MiAntenna | null)[] = [];
		const pendingChecks: Promise<void>[] = [];
		for (const antenna of antennas) {
			const settings = this.antennaMatchSettings.get(antenna) ?? this.compileMatchSettings(antenna);
			if (!this.checkHitAntennaSync(antenna, note, noteUser, settings, context)) continue;

			const index = candidates.push(antenna) - 1;
			if (note.visibility === 'followers' || antenna.src === 'list') {
				pendingChecks.push(this.checkHitAntennaAsync(antenna, note).then(hit => {
					if (!hit) candidates[index] = null;
				}));
			}
		}
		if (pendingChecks.length > 0) await Promise.all(pendingChecks);

		const matchedAntennas = candidates.filter(antenna => antenna !== null);
		if (matchedAntennas.length === 0) return;

		const redisPipeline = this.redisForTimelines.pipeline();

		const policies = new Map((await Promise.allSettled(Array.from(new Set(matchedAntennas.map(antenna => antenna.userId))).map(async userId => [userId, await this.roleService.getUserPolicies(userId)] as const)))
			.filter((result): result is PromiseFulfilledResult<[string, RolePolicies]> => result.status === 'fulfilled')
			.map(result => result.value));

		for (const antenna of matchedAntennas) {
			const { antennaNotesLimit } = policies.get(antenna.userId) ?? await this.roleService.getUserPolicies(antenna.userId);

			this.fanoutTimelineService.push(`antennaTimeline:${antenna.id}`, note.id, antennaNotesLimit, redisPipeline);
			this.globalEventService.publishAntennaStream(antenna.id, 'note', note);
		}

		redisPipeline.exec();
	}

	private compileMatchSettings(antenna: MiAntenna): AntennaMatchSettings {
		const keywords = antenna.keywords.map(group => group.filter(keyword => keyword !== '')).filter(group => group.length > 0);
		const excludeKeywords = antenna.excludeKeywords.map(group => group.filter(keyword => keyword !== '')).filter(group => group.length > 0);
		const keywordsLower = antenna.caseSensitive ? undefined : keywords.map(group => group.map(keyword => keyword.toLowerCase()));
		const excludeKeywordsLower = antenna.caseSensitive ? undefined : excludeKeywords.map(group => group.map(keyword => keyword.toLowerCase()));

		const userAcctsSet = antenna.src === 'users' || antenna.src === 'users_blacklist'
			? new Set(antenna.users.map(acct => {
				const { username, host } = Acct.parse(acct);
				return this.utilityService.getFullApAccount(username, host).toLowerCase();
			}))
			: undefined;
		return { keywords, keywordsLower, excludeKeywords, excludeKeywordsLower, userAcctsSet };
	}

	private getNoteMatchContext(note: AntennaNote, noteUser: AntennaNoteUser): AntennaNoteMatchContext {
		return {
			noteFullApAccountLower: this.utilityService.getFullApAccount(noteUser.username, noteUser.host).toLowerCase(),
			noteText: (note.text ?? '') + '\n' + (note.cw ?? ''),
		};
	}

	@bindThis
	public async checkHitAntenna(antenna: MiAntenna, note: AntennaNote, noteUser: AntennaNoteUser): Promise<boolean> {
		const settings = this.compileMatchSettings(antenna);
		const context = this.getNoteMatchContext(note, noteUser);
		if (!this.checkHitAntennaSync(antenna, note, noteUser, settings, context)) return false;
		if (note.visibility === 'followers' || antenna.src === 'list') return this.checkHitAntennaAsync(antenna, note);
		return true;
	}

	private checkHitAntennaSync(
		antenna: MiAntenna,
		note: AntennaNote,
		noteUser: AntennaNoteUser,
		settings: AntennaMatchSettings,
		context: AntennaNoteMatchContext,
	): boolean {
		if (antenna.excludeNotesInSensitiveChannel && note.channel?.isSensitive) return false;

		if (antenna.excludeBots && noteUser.isBot) return false;

		if (antenna.localOnly && noteUser.host != null) return false;

		if (!antenna.withReplies && note.replyId != null) return false;

		if (note.visibility === 'specified') {
			if (note.userId !== antenna.userId) {
				if (note.visibleUserIds == null) return false;
				if (!note.visibleUserIds.includes(antenna.userId)) return false;
			}
		}

		if (antenna.src === 'list' && antenna.userListId == null) return false;

		if (settings.userAcctsSet) {
			const hasAcct = settings.userAcctsSet.has(context.noteFullApAccountLower);
			if (antenna.src === 'users' ? !hasAcct : hasAcct) return false;
		}

		if (antenna.withFile && note.fileIds?.length === 0) return false;

		const keywords = settings.keywordsLower ?? settings.keywords;
		const excludeKeywords = settings.excludeKeywordsLower ?? settings.excludeKeywords;
		if (keywords.length === 0 && excludeKeywords.length === 0) return true;
		if (note.text == null && note.cw == null) return false;

		const text = antenna.caseSensitive ? context.noteText : (context.noteTextLower ??= context.noteText.toLowerCase());
		if (keywords.length > 0 && !keywords.some(group => group.every(keyword => text.includes(keyword)))) return false;
		if (excludeKeywords.some(group => group.every(keyword => text.includes(keyword)))) return false;

		// TODO: eval expression
		return true;
	}

	// NOTE: フォローしているユーザーのノート、リストのユーザーのノート、グループのユーザーのノート指定はパフォーマンス上の理由で無効になっている
	private async checkHitAntennaAsync(antenna: MiAntenna, note: AntennaNote): Promise<boolean> {
		if (note.visibility === 'followers') {
			const isFollowing = Object.hasOwn(await this.cacheService.userFollowingsCache.fetch(antenna.userId), note.userId);
			if (!isFollowing && antenna.userId !== note.userId) return false;
		}

		if (antenna.src === 'list' && antenna.userListId != null) {
			return this.userListMembershipsRepository.exists({
				where: {
					userListId: antenna.userListId,
					userId: note.userId,
				},
			});
		}

		return true;
	}

	@bindThis
	public async getAntennas() {
		if (!this.antennasFetched) {
			const antennas = await this.antennasRepository.findBy({
				isActive: true,
			});
			for (const antenna of antennas) {
				this.antennaMatchSettings.set(antenna, this.compileMatchSettings(antenna));
			}
			this.antennas = antennas;
			this.antennasFetched = true;
		}

		return this.antennas;
	}

	@bindThis
	public async onMoveAccount(src: MiUser, dst: MiUser): Promise<void> {
		// There is a possibility for users to add the srcUser to their antennas, but it's low, so we don't check it.

		// Get MiAntenna[] from cache and filter to select antennas with the src user is in the users list
		const srcUserAcct = this.utilityService.getFullApAccount(src.username, src.host).toLowerCase();
		const antennasToMigrate = (await this.getAntennas()).filter(antenna => {
			return antenna.users.some(user => {
				const { username, host } = Acct.parse(user);
				return this.utilityService.getFullApAccount(username, host).toLowerCase() === srcUserAcct;
			});
		});

		if (antennasToMigrate.length === 0) return;

		const antennaIds = antennasToMigrate.map(x => x.id);

		// Update the antennas by appending dst users acct to the users list
		const dstUserAcct = '@' + Acct.toString({ username: dst.username, host: dst.host });

		await this.antennasRepository.createQueryBuilder('antenna')
			.update()
			.set({
				users: () => 'array_append(antenna.users, :dstUserAcct)',
			})
			.where('antenna.id IN (:...antennaIds)', { antennaIds })
			.setParameters({ dstUserAcct })
			.execute();

		// announce update to event
		for (const newAntenna of await this.antennasRepository.findBy({ id: In(antennaIds) })) {
			this.globalEventService.publishInternalEvent('antennaUpdated', newAntenna);
		}
	}

	@bindThis
	public dispose(): void {
		getRedisPubSubMessages(this.redisForSub).off('message', this.onRedisMessage);
	}

	@bindThis
	public onApplicationShutdown(_signal?: string | undefined): void {
		this.dispose();
	}
}
