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

const AntennaFilter = {
	LocalOnly: 1,
	WithFile: 2,
	WithoutReplies: 4,
} as const;

function getAntennaFilter(antenna: MiAntenna): number {
	return (antenna.localOnly ? AntennaFilter.LocalOnly : 0)
		| (antenna.withFile ? AntennaFilter.WithFile : 0)
		| (antenna.withReplies ? 0 : AntennaFilter.WithoutReplies);
}

@Injectable()
export class AntennaService implements OnApplicationShutdown {
	private antennasFetched: boolean;
	private antennas: MiAntenna[];
	private loadingAntennas?: Promise<void>;
	private readonly antennaMatchSettings = new WeakMap<MiAntenna, AntennaMatchSettings & { order: number }>();
	private readonly antennasByAccount = new Map<string, Set<MiAntenna>>();
	private readonly antennasByFilter = new Map<number, Set<MiAntenna>>();
	private nextAntennaOrder = 0;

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
		if (!this.antennasFetched) return;
		if (obj.channel !== 'internal') return;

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
				const idx = this.antennas.findIndex(a => a.id === body.id);
				const previous = this.antennas[idx];
				this.indexAntenna(antenna, previous && this.antennaMatchSettings.get(previous)?.order);
				if (previous) {
					this.unindexAntenna(previous);
					this.antennas[idx] = antenna;
				} else {
					// An update can activate an antenna that was absent from the database snapshot.
					this.antennas.push(antenna);
				}
				break;
			}
			case 'antennaDeleted': {
				const idx = this.antennas.findIndex(a => a.id === body.id);
				if (idx < 0) break;
				this.unindexAntenna(this.antennas[idx]);
				this.antennas = this.antennas.filter(a => a.id !== body.id);
				break;
			}
		}
	}

	private indexAntenna(antenna: MiAntenna, order = this.nextAntennaOrder++): void {
		const settings = this.compileMatchSettings(antenna);
		this.antennaMatchSettings.set(antenna, { ...settings, order });
		if (antenna.src === 'users') {
			for (const acct of settings.userAcctsSet!) this.addToBucket(this.antennasByAccount, acct, antenna);
		} else {
			this.addToBucket(this.antennasByFilter, getAntennaFilter(antenna), antenna);
		}
	}

	private addToBucket<K>(index: Map<K, Set<MiAntenna>>, key: K, antenna: MiAntenna): void {
		let bucket = index.get(key);
		if (!bucket) {
			bucket = new Set();
			index.set(key, bucket);
		}
		bucket.add(antenna);
	}

	private unindexAntenna(antenna: MiAntenna): void {
		if (antenna.src === 'users') {
			for (const acct of this.antennaMatchSettings.get(antenna)!.userAcctsSet!) {
				const bucket = this.antennasByAccount.get(acct)!;
				bucket.delete(antenna);
				if (bucket.size === 0) this.antennasByAccount.delete(acct);
			}
		} else {
			this.antennasByFilter.get(getAntennaFilter(antenna))?.delete(antenna);
		}
	}

	private *getCandidates(note: MiNote, noteUser: AntennaNoteUser, account: string): Iterable<MiAntenna> {
		const indexedUsers = this.antennasByAccount.get(account);
		if (indexedUsers) yield* indexedUsers;

		const excludedFilters = (noteUser.host != null ? AntennaFilter.LocalOnly : 0)
			| (note.fileIds?.length === 0 ? AntennaFilter.WithFile : 0)
			| (note.replyId != null ? AntennaFilter.WithoutReplies : 0);
		for (const [filter, antennas] of this.antennasByFilter) {
			if ((filter & excludedFilters) === 0) yield* antennas;
		}
	}

	@bindThis
	public async addNoteToAntennas(note: MiNote, noteUser: AntennaNoteUser): Promise<void> {
		await this.getAntennas();
		const context = this.getNoteMatchContext(note, noteUser);
		const candidates: ({ antenna: MiAntenna; order: number } | null)[] = [];
		const pendingChecks: Promise<void>[] = [];
		for (const antenna of this.getCandidates(note, noteUser, context.noteFullApAccountLower)) {
			const settings = this.antennaMatchSettings.get(antenna)!;
			if (!this.checkHitAntennaSync(antenna, note, noteUser, settings, context)) continue;

			const index = candidates.push({ antenna, order: settings.order }) - 1;
			if (note.visibility === 'followers' || antenna.src === 'list') {
				pendingChecks.push(this.checkHitAntennaAsync(antenna, note).then(hit => {
					if (!hit) candidates[index] = null;
				}));
			}
		}
		if (pendingChecks.length > 0) await Promise.all(pendingChecks);

		// Restore antenna order across buckets before publishing.
		const matchedAntennas = candidates.filter(candidate => candidate !== null)
			.sort((a, b) => a.order - b.order)
			.map(({ antenna }) => antenna);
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
			this.loadingAntennas ??= this.loadAntennas().finally(() => { this.loadingAntennas = undefined; });
			await this.loadingAntennas;
		}
		return this.antennas;
	}

	private async loadAntennas(): Promise<void> {
		const messages = getRedisPubSubMessages(this.redisForSub);
		const pending: RedisPubSubMessage[] = [];
		const buffer = (obj: RedisPubSubMessage) => {
			if (obj.channel !== 'internal') return;
			const { type } = obj.message;
			if (type === 'antennaCreated' || type === 'antennaUpdated' || type === 'antennaDeleted') pending.push(obj);
		};
		// Replay changes received while fetching the initial snapshot.
		messages.on('message', buffer);
		try {
			const antennas = await this.antennasRepository.findBy({ isActive: true });
			for (const antenna of antennas) this.indexAntenna(antenna);
			this.antennas = antennas;
			this.antennasFetched = true;
			for (const obj of pending) this.onRedisMessage(obj);
		} catch (error) {
			this.antennas = [];
			this.antennasFetched = false;
			this.antennasByAccount.clear();
			this.antennasByFilter.clear();
			throw error;
		} finally {
			messages.off('message', buffer);
		}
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
