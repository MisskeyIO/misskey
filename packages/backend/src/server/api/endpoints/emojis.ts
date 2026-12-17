/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { IsNull } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import { bindThis } from '@/decorators.js';
import { MemorySingleCache } from '@/misc/cache.js';
import { getRedisPubSubMessages, type RedisPubSubMessage } from '@/misc/redis-pubsub.js';
import type { Packed } from '@/misc/json-schema.js';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { EmojisRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { EmojiEntityService } from '@/core/entities/EmojiEntityService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['meta'],

	requireCredential: false,
	allowGet: true,
	cacheSec: 3600,

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			emojis: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'object',
					optional: false, nullable: false,
					ref: 'EmojiSimple',
				},
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
	},
	required: [],
} as const;

type EmojisResponse = { emojis: Packed<'EmojiSimple'>[] };

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> implements OnApplicationShutdown { // eslint-disable-line import/no-default-export
	private readonly cache = new MemorySingleCache<EmojisResponse>(60 * 1000);
	private inFlight: Promise<EmojisResponse> | undefined;
	private readonly cacheEnabled = process.env.NODE_ENV !== 'test';

	constructor(
		@Inject(DI.redisForSub)
		private redisForSub: Redis,

		@Inject(DI.emojisRepository)
		private emojisRepository: EmojisRepository,

		private emojiEntityService: EmojiEntityService,
	) {
		super(meta, paramDef, () => this.getEmojis());
		if (this.cacheEnabled) {
			getRedisPubSubMessages(this.redisForSub).on('message', this.onMessage);
		}
	}

	private async getEmojis(): Promise<EmojisResponse> {
		if (!this.cacheEnabled) return this.loadEmojis();

		const cached = this.cache.get();
		if (cached) return cached;

		if (this.inFlight) return this.inFlight;

		// Keep HTTP-only pods unsubscribed from the noisy streaming host channel (P3-05);
		// all-in-one pods still get immediate invalidation via broadcast events, and 60s TTL bounds staleness.
		const pending = this.loadEmojis()
			.then(result => {
				// Invalidation can detach a load that started before the write.
				if (this.inFlight === pending) this.cache.set(result);
				return result;
			}).finally(() => {
				if (this.inFlight === pending) this.inFlight = undefined;
			});
		this.inFlight = pending;
		return pending;
	}

	private async loadEmojis(): Promise<EmojisResponse> {
		const emojis = await this.emojisRepository.find({
			where: {
				host: IsNull(),
			},
			order: {
				category: 'ASC',
				name: 'ASC',
			},
		});

		return {
			emojis: await this.emojiEntityService.packSimpleMany(emojis),
		};
	}

	@bindThis
	private onMessage(event: RedisPubSubMessage): void {
		if (event.channel !== 'broadcast') return;
		const { type } = event.message;
		if (type === 'emojiAdded' || type === 'emojiUpdated' || type === 'emojiDeleted') {
			this.cache.delete();
			this.inFlight = undefined;
		}
	}

	public onApplicationShutdown(): void {
		if (!this.cacheEnabled) return;
		getRedisPubSubMessages(this.redisForSub).off('message', this.onMessage);
		this.cache.delete();
		this.inFlight = undefined;
	}
}
