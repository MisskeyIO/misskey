/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { recapContext } from '@/misc/recap-2026.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';

export const meta = {
	tags: ['account'],
	requireCredential: true,
	secure: true,
	prohibitMoved: true,
	allowGet: true,
	nativeGetOnly: true,
	limit: {
		duration: 60_000,
		max: 12,
	},
	res: {
		type: 'object', optional: false, nullable: false,
		properties: {
			origin: { type: 'string', optional: false, nullable: false },
			subject: { type: 'string', optional: false, nullable: false },
			closesAt: { type: 'integer', optional: false, nullable: false },
			serverTime: { type: 'integer', optional: false, nullable: false },
		},
	},
	errors: {
		unavailable: {
			message: 'The year in review is not available.',
			code: 'RECAP_UNAVAILABLE',
			id: '32258c62-a007-4a19-9cf4-9d0369432600',
			httpStatusCode: 410,
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {},
	required: [],
	additionalProperties: false,
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.config)
		config: Pick<Config, 'url'>,
	) {
		super(meta, paramDef, async (_params, me) => {
			const context = recapContext(me, config.url, process.env, Date.now());
			if (!context) throw new ApiError(meta.errors.unavailable);
			return context;
		});
	}
}
