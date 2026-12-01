/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import type { Config } from '@/config.js';
import type { MiNotification } from '@/models/Notification.js';
import type { Redis } from 'ioredis';
import { IdService } from '@/core/IdService.js';
import { NotificationService } from '@/core/NotificationService.js';

const config = { id: 'aidx' } as Config;
const idService = new IdService(config);
const timestamp = Date.UTC(2026, 6, 1);
const userId = 'notification-test-user';

function notificationId(date: number, sequence: number): string {
	return idService.gen(date).slice(0, 8) + sequence.toString(36).padStart(8, '0');
}

function entry(date: number, sequence: number, legacy = false, type: MiNotification['type'] = 'test'): [string, string[]] {
	const streamSequence = BigInt.asUintN(legacy ? 24 : 64, BigInt(sequence));
	return [`${date}-${streamSequence}`, ['data', JSON.stringify({
		id: notificationId(date, sequence),
		createdAt: new Date(date),
		type,
	})]];
}

function streamPosition(id: string): bigint {
	const [date, sequence] = id.split('-');
	return (BigInt(date) << 64n) + BigInt(sequence);
}

function createService(entries: ReturnType<typeof entry>[]) {
	function range(key: string, start: string, end: string, count: number, reverse: boolean) {
		expect(key).toBe(`notificationTimeline:${userId}`);
		const min = start === '-' ? 0n : start.startsWith('(') ? streamPosition(start.slice(1)) + 1n : streamPosition(start);
		const max = end === '+' ? (1n << 128n) - 1n : end.startsWith('(') ? streamPosition(end.slice(1)) - 1n : streamPosition(end);
		const matches = entries.filter(([id]) => {
			const position = streamPosition(id);
			return position >= min && position <= max;
		});
		return Promise.resolve((reverse ? matches.reverse() : matches).slice(0, count));
	}

	const redis = {
		xrange: (key: string, start: string, end: string, _count?: 'COUNT', count = entries.length) => range(key, start, end, count, false),
		xrevrange: (key: string, end: string, start: string, _count: 'COUNT', count: number) => range(key, start, end, count, true),
	};

	return new NotificationService(
		config,
		redis as unknown as Redis,
		{} as never,
		{} as never,
		idService,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
	);
}

const legacyRows = [
	entry(timestamp, (1 << 24) + 1, true),
	entry(timestamp, 2, true),
	entry(timestamp, 3, true),
	entry(timestamp, 4, true),
];
const [first, second, third, fourth] = legacyRows.map(([, fields]) => (JSON.parse(fields[1]) as MiNotification).id);

describe('NotificationService pagination', () => {
	test('pages through 28 legacy and 7 current rows backward without skips or duplicates', async () => {
		const entries = Array.from({ length: 35 }, (_, i) =>
			entry(timestamp + i, (1 << 24) + i, i < 28));
		const service = createService(entries);
		const expected = entries.map(([, fields]) => (JSON.parse(fields[1]) as MiNotification).id).reverse();
		const ids: string[] = [];
		for (let i = 0; i < 7; i++) {
			const page = await service.getNotifications(userId, { limit: 5, untilId: ids.at(-1) });
			expect(page).toHaveLength(5);
			ids.push(...page.map(notification => notification.id));
		}
		expect(new Set(ids).size).toBe(35);
		expect(ids).toEqual(expected);
		await expect(service.getNotifications(userId, { untilId: ids.at(-1) })).resolves.toEqual([]);
	});

	test.each([false, true])('pages backward in Redis order within one millisecond (uppercase cursor: %s)', async uppercase => {
		const service = createService(legacyRows);
		let untilId: string | undefined;
		for (const id of [fourth, third, second, first]) {
			const page = await service.getNotifications(userId, { untilId, limit: 1 });
			expect(page.map(notification => notification.id)).toEqual([id]);
			untilId = uppercase ? id.toUpperCase() : id;
		}
		await expect(service.getNotifications(userId, { untilId })).resolves.toEqual([]);
	});

	test.each([false, true])('pages forward from a legacy row through the current boundary (uppercase cursor: %s)', async uppercase => {
		const date = timestamp + 1;
		const currentSequence = (1 << 24) + 42;
		const service = createService([...legacyRows, entry(date, currentSequence)]);
		let sinceId = first;
		for (const id of [second, third, fourth, notificationId(date, currentSequence)]) {
			const page = await service.getNotifications(userId, { sinceId: uppercase ? sinceId.toUpperCase() : sinceId, limit: 1 });
			expect(page.map(notification => notification.id)).toEqual([id]);
			sinceId = id;
		}
		await expect(service.getNotifications(userId, { sinceId })).resolves.toEqual([]);
	});

	test('applies both bounds exclusively and returns descending Redis order within the same millisecond', async () => {
		const service = createService(legacyRows);
		const page = await service.getNotifications(userId, { sinceId: first.toUpperCase(), untilId: fourth.toUpperCase() });
		expect(page.map(notification => notification.id)).toEqual([third, second]);
		await expect(service.getNotifications(userId, { sinceId: fourth, untilId: first })).resolves.toEqual([]);
		await expect(service.getNotifications(userId, { sinceId: first, untilId: first.toUpperCase() })).resolves.toEqual([]);
	});

	test('prefers the matching current row when its truncated sequence belongs to another notification', async () => {
		const sequence = (2 << 24) + 2;
		const service = createService([...legacyRows, entry(timestamp, sequence)]);
		const cursor = notificationId(timestamp, sequence).toUpperCase();
		const page = await service.getNotifications(userId, { untilId: cursor, limit: 1 });
		expect(page.map(notification => notification.id)).toEqual([fourth]);
		await expect(service.getNotifications(userId, { sinceId: cursor })).resolves.toEqual([]);
	});

	test('uses the computed bound for a missing cursor that shares a legacy sequence', async () => {
		const service = createService(legacyRows);
		const untilId = notificationId(timestamp, (2 << 24) + 2);
		const page = await service.getNotifications(userId, { untilId });
		expect(page.map(notification => notification.id)).toEqual([fourth, third, second, first]);
		await expect(service.getNotifications(userId, { sinceId: untilId })).resolves.toEqual([]);
	});

	test('continues past filtered-out batches while keeping the opposite bound', async () => {
		const date = timestamp + 1;
		const entries = [
			...legacyRows,
			entry(date, 1, false, 'follow'),
			entry(date, 2, false, 'follow'),
			entry(date, 3),
			entry(date, 4),
		];
		const service = createService(entries);
		const result = await service.getNotifications(userId, {
			sinceId: second, untilId: notificationId(date, 4), includeTypes: ['follow'], limit: 1,
		});
		expect(result.map(notification => notification.id)).toEqual([notificationId(date, 2)]);
		const forward = await service.getNotifications(userId, { sinceId: first, excludeTypes: ['test'], limit: 2 });
		expect(forward.map(notification => notification.id)).toEqual([notificationId(date, 1)]);
		const next = await service.getNotifications(userId, { sinceId: forward[0].id, excludeTypes: ['test'], limit: 2 });
		expect(next.map(notification => notification.id)).toEqual([notificationId(date, 2)]);
		await expect(service.getNotifications(userId, {
			sinceId: second, untilId: fourth, includeTypes: ['follow'], limit: 1,
		})).resolves.toEqual([]);
	});
});
