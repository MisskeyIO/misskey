/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Redis, SentinelConnector } from 'ioredis';
import { runWithoutActiveSpan } from '@/core/telemetry/telemetry-registry.js';
import type { AbstractConnector, RedisOptions } from 'ioredis';

type ConnectorEventEmitter = Parameters<AbstractConnector['connect']>[0];

// ioredis only exposes its standalone connector from this CommonJS submodule.
const { default: StandaloneConnector }: typeof import('ioredis/built/connectors/StandaloneConnector.js') =
	createRequire(import.meta.url)('ioredis/built/connectors/StandaloneConnector.js');

class DetachedStandaloneConnector extends StandaloneConnector {
	public override connect(emit: ConnectorEventEmitter) {
		// The connector schedules socket creation on the next tick. Keep that tick
		// outside the active span so socket reads don't inherit a finished redis-connect span.
		return runWithoutActiveSpan(() => super.connect(emit));
	}
}

class DetachedSentinelConnector extends SentinelConnector {
	public override connect(emit: ConnectorEventEmitter) {
		// ioredis only sets the emitter when it constructs the default Sentinel connector.
		if (this.options.failoverDetector && !this.emitter) {
			// Redis forwards the optional error argument as undefined for these events.
			const forward = emit as (type: string, error?: Error) => void;
			this.emitter = new EventEmitter()
				.on('sentinelReconnecting', () => forward('sentinelReconnecting'))
				.on('failoverSubscribed', () => forward('failoverSubscribed'));
		}
		return runWithoutActiveSpan(() => super.connect(emit));
	}
}

function DetachedRedisConnector(options: RedisOptions): AbstractConnector {
	return options.sentinels ? new DetachedSentinelConnector(options) : new DetachedStandaloneConnector(options);
}

/** Detaches socket creation from telemetry spans while respecting custom connectors and duplicate() overrides. */
export function withDetachedRedisConnector(options: RedisOptions): RedisOptions {
	if (options.Connector) return options;

	// ioredis calls this function with new and passes the merged Redis options.
	const Connector = DetachedRedisConnector as unknown as NonNullable<RedisOptions['Connector']>;
	return { ...options, Connector };
}

export function createRedisClient(options: RedisOptions): Redis {
	return new Redis(withDetachedRedisConnector(options));
}
