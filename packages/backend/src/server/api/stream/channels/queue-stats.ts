/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, Scope } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { QueueStatsService } from '@/daemons/QueueStatsService.js';
import { bindThis } from '@/decorators.js';
import { isJsonObject } from '@/misc/json-value.js';
import type { JsonObject, JsonValue } from '@/misc/json-value.js';
import Channel, { type ChannelRequest } from '../channel.js';

@Injectable({ scope: Scope.TRANSIENT })
export class QueueStatsChannel extends Channel {
	public readonly chName = 'queueStats';
	public static shouldShare = true;
	public static requireCredential = false as const;

	constructor(
		@Inject(REQUEST)
		request: ChannelRequest,

		private queueStatsService: QueueStatsService,
	) {
		super(request);
	}

	@bindThis
	public init(): void {
		this.queueStatsService.subscribe(this.onStats);
	}

	@bindThis
	private onStats(stats: JsonObject): void {
		this.send('stats', stats);
	}

	@bindThis
	public onMessage(type: string, body: JsonValue): void {
		if (type !== 'requestLog' || !isJsonObject(body)) return;
		if (typeof body.id !== 'string' || typeof body.length !== 'number') return;
		this.send('statsLog', []);
	}

	@bindThis
	public dispose(): void {
		this.queueStatsService.unsubscribe(this.onStats);
	}
}
