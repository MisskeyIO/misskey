/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Brackets } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import JSON5 from 'json5';
import type { Packed } from '@/misc/json-schema.js';
import type { MiMeta } from '@/models/Meta.js';
import type { AdsRepository } from '@/models/_.js';
import { MAX_NOTE_TEXT_LENGTH } from '@/const.js';
import { bindThis } from '@/decorators.js';
import { SystemAccountService } from '@/core/SystemAccountService.js';
import { getRedisPubSubMessages, type RedisPubSubMessage } from '@/misc/redis-pubsub.js';
import type { MiAd } from '@/models/Ad.js';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { DEFAULT_POLICIES } from '@/core/RoleService.js';
import { envOption } from '@/env.js';

const META_CACHE_TTL = 5000;

@Injectable()
export class MetaEntityService implements OnApplicationShutdown {
	private readonly cacheEnabled = process.env.NODE_ENV !== 'test';
	private cached: { value: Packed<'MetaLite'>; expiresAt: number } | undefined;
	private inFlight: Promise<Packed<'MetaLite'>> | undefined;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.adsRepository)
		private adsRepository: AdsRepository,

		private systemAccountService: SystemAccountService,
		@Inject(DI.redisForSub)
		private redisForSub: Redis,
	) {
		if (this.cacheEnabled) {
			getRedisPubSubMessages(this.redisForSub).on('message', this.onMessage);
		}
	}

	@bindThis
	public async pack(meta?: MiMeta): Promise<Packed<'MetaLite'>> {
		const now = new Date();
		// Detailed callers pass an explicit instance and always read current ads.
		if (meta || !this.cacheEnabled) {
			return this.packLite(meta ?? this.meta, await this.fetchAds(now, now));
		}

		if (this.cached && now.getTime() < this.cached.expiresAt) return this.cached.value;
		if (this.inFlight) return this.inFlight;
		this.cached = undefined;

		const midnight = new Date(now);
		midnight.setHours(24, 0, 0, 0);
		let expiresAt = Math.min(now.getTime() + META_CACHE_TTL, midnight.getTime());
		// Fetch upcoming ads too so a scheduled start can expire the response.
		const pending = this.fetchAds(now, new Date(expiresAt)).then(ads => {
			const activeAds = ads.filter(ad => {
				if (ad.startsAt > now) {
					expiresAt = Math.min(expiresAt, ad.startsAt.getTime());
					return false;
				}
				expiresAt = Math.min(expiresAt, ad.expiresAt.getTime());
				return true;
			});
			const value = this.packLite(this.meta, activeAds);
			if (this.inFlight === pending) this.cached = { value, expiresAt };
			return value;
		}).finally(() => {
			if (this.inFlight === pending) this.inFlight = undefined;
		});
		this.inFlight = pending;
		return pending;
	}

	private fetchAds(now: Date, startsBy: Date): Promise<MiAd[]> {
		return this.adsRepository.createQueryBuilder('ads')
			.where('ads.expiresAt > :now', { now })
			.andWhere('ads.startsAt <= :startsBy', { startsBy })
			.andWhere(new Brackets(qb => {
				// 曜日のビットフラグを確認する
				qb.where('ads.dayOfWeek & :dayOfWeek > 0', { dayOfWeek: 1 << now.getDay() })
					.orWhere('ads.dayOfWeek = 0');
			}))
			.getMany();
	}

	private packLite(instance: MiMeta, ads: MiAd[]): Packed<'MetaLite'> {
		// クライアントの手間を減らすためあらかじめJSONに変換しておく
		let defaultLightTheme = null;
		let defaultDarkTheme = null;
		if (instance.defaultLightTheme) {
			try {
				defaultLightTheme = JSON.stringify(JSON5.parse(instance.defaultLightTheme));
			} catch (_) {
			}
		}
		if (instance.defaultDarkTheme) {
			try {
				defaultDarkTheme = JSON.stringify(JSON5.parse(instance.defaultDarkTheme));
			} catch (_) {
			}
		}

		const packed: Packed<'MetaLite'> = {
			maintainerName: instance.maintainerName,
			maintainerEmail: instance.maintainerEmail,

			version: this.config.version,
			providesTarball: this.config.publishTarballInsteadOfProvideRepositoryUrl,

			name: instance.name,
			shortName: instance.shortName,
			uri: this.config.url,
			description: instance.description,
			langs: instance.langs,
			dimensions: instance.dimensions,
			tosUrl: instance.termsOfServiceUrl,
			repositoryUrl: instance.repositoryUrl,
			feedbackUrl: instance.feedbackUrl,
			impressumUrl: instance.impressumUrl,
			privacyPolicyUrl: instance.privacyPolicyUrl,
			inquiryUrl: instance.inquiryUrl,
			disableRegistration: instance.disableRegistration || envOption.disableRegistration,
			emailRequiredForSignup: instance.emailRequiredForSignup,
			enableHcaptcha: instance.enableHcaptcha,
			hcaptchaSiteKey: instance.hcaptchaSiteKey,
			enableMcaptcha: instance.enableMcaptcha,
			mcaptchaSiteKey: instance.mcaptchaSitekey,
			mcaptchaInstanceUrl: instance.mcaptchaInstanceUrl,
			enableRecaptcha: instance.enableRecaptcha,
			recaptchaSiteKey: instance.recaptchaSiteKey,
			enableTurnstile: instance.enableTurnstile,
			turnstileSiteKey: instance.turnstileSiteKey,
			googleAnalyticsId: instance.googleAnalyticsId,
			enableTestcaptcha: instance.enableTestcaptcha,
			swPublickey: instance.swPublicKey,
			themeColor: instance.themeColor,
			mascotImageUrl: instance.mascotImageUrl ?? '/assets/ai.png',
			bannerUrl: instance.bannerUrl,
			infoImageUrl: instance.infoImageUrl,
			serverErrorImageUrl: instance.serverErrorImageUrl,
			notFoundImageUrl: instance.notFoundImageUrl,
			iconUrl: instance.iconUrl,
			backgroundImageUrl: instance.backgroundImageUrl,
			logoImageUrl: instance.logoImageUrl,
			maxNoteTextLength: MAX_NOTE_TEXT_LENGTH,
			defaultLightTheme,
			defaultDarkTheme,
			clientOptions: instance.clientOptions,
			ads: ads.map(ad => ({
				id: ad.id,
				url: ad.url,
				place: ad.place as 'square' | 'horizontal' | 'horizontal-big' | 'vertical',
				ratio: ad.ratio,
				imageUrl: ad.imageUrl,
				imageBlurhash: ad.imageBlurhash,
				dayOfWeek: ad.dayOfWeek,
				isSensitive: ad.isSensitive ? true : undefined,
			})),
			wellKnownWebsites: instance.wellKnownWebsites,
			notesPerOneAd: instance.notesPerOneAd,
			enableEmail: instance.enableEmail,
			enableServiceWorker: instance.enableServiceWorker,

			translatorAvailable: instance.deeplAuthKey != null,

			serverRules: instance.serverRules,

			policies: { ...DEFAULT_POLICIES, ...instance.policies },

			sentryForFrontend: this.config.sentryForFrontend ?? null,
			mediaProxy: this.config.mediaProxy,
			enableUrlPreview: instance.urlPreviewEnabled,
			enableSkebStatus: !!this.config.skebStatus,
			noteSearchableScope: (this.config.fulltextSearch?.provider === 'meilisearch' && this.config.meilisearch?.scope === 'local') ? 'local' : 'global',
			maxFileSize: this.config.maxFileSize,
			federation: this.meta.federation,
		};

		return packed;
	}

	@bindThis
	public async packDetailed(meta?: MiMeta): Promise<Packed<'MetaDetailed'>> {
		let instance = meta;

		if (!instance) {
			instance = this.meta;
		}

		const packed = await this.pack(instance);

		const proxyAccount = await this.systemAccountService.fetch('proxy');

		return {
			...packed,
			cacheRemoteFiles: instance.cacheRemoteFiles,
			cacheRemoteSensitiveFiles: instance.cacheRemoteSensitiveFiles,
			requireSetup: this.meta.rootUserId == null,
			proxyAccountName: proxyAccount.username,
			features: {
				localTimeline: instance.policies.ltlAvailable,
				globalTimeline: instance.policies.gtlAvailable,
				registration: !instance.disableRegistration,
				emailRequiredForSignup: instance.emailRequiredForSignup,
				hCaptcha: instance.enableHcaptcha,
				hcaptcha: instance.enableHcaptcha,
				mCaptcha: instance.enableMcaptcha,
				mcaptcha: instance.enableMcaptcha,
				reCaptcha: instance.enableRecaptcha,
				recaptcha: instance.enableRecaptcha,
				turnstile: instance.enableTurnstile,
				objectStorage: instance.useObjectStorage,
				serviceWorker: instance.enableServiceWorker,
				miauth: true,
			},
		};
	}

	@bindThis
	private onMessage(event: RedisPubSubMessage): void {
		if (event.channel === 'internal' && event.message.type === 'metaUpdated') {
			this.cached = undefined;
			this.inFlight = undefined;
		}
	}

	public onApplicationShutdown(): void {
		if (!this.cacheEnabled) return;
		getRedisPubSubMessages(this.redisForSub).off('message', this.onMessage);
		this.cached = undefined;
		this.inFlight = undefined;
	}
}
