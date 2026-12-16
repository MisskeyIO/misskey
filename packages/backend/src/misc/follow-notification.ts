/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Redis } from 'ioredis';

// The cutoff must outlive any pending write it can block. No per-account
// state is retained after that window.
export const followWriteLifetimeMs = 12 * 60 * 60 * 1000;
export const followDispatchWindowMs = 1000;
export const followCutoffKey = (sender: string): string => `followNotificationCutoff:${sender}`;

export interface PendingFollow {
	recipient: string;
	sender: string;
	createdAt: number;
	streamId: string;
	data: string;
}

const checkCutoff = `
	local cutoff = redis.call('GET', KEYS[2])
	if cutoff and tonumber(ARGV[1]) <= tonumber(cutoff) then return 0 end
`;

const append = `
	${checkCutoff}
	local now = redis.call('TIME')
	local nowMs = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
	if nowMs >= tonumber(ARGV[1]) + ${followWriteLifetimeMs} then return 0 end
	return redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[4], ARGV[2], 'data', ARGV[3])
`;

// A retry can have a later stream ID but still belong to the old follow.
// Check the original creation time and append in the same Redis operation.
export async function appendFollowNotification(redis: Redis, row: PendingFollow, maxCount: number): Promise<string | null> {
	const id = await redis.eval(append, 2, `notificationTimeline:${row.recipient}`, followCutoffKey(row.sender),
		row.createdAt, row.streamId, row.data, maxCount);
	if (id === 0) return null;
	if (id !== row.streamId) throw new Error('Unexpected follow notification stream ID.');
	return row.streamId;
}

const readForDispatch = `
	${checkCutoff}
	local rows = redis.call('XRANGE', KEYS[1], ARGV[2], ARGV[2])
	if #rows ~= 1 or rows[1][1] ~= ARGV[2] then return 0 end
	local fields = rows[1][2]
	if #fields ~= 2 or fields[1] ~= 'data' or fields[2] ~= ARGV[3] then return 0 end
	if ARGV[4] == '1' then return redis.call('GET', KEYS[3]) or 1 end
	return 1
`;

// Return a single snapshot of the row and read position. Stream sequences
// are 64-bit integers, so compare them on the caller side using BigInt.
export async function readFollowForDispatch(redis: Redis, row: PendingFollow, unreadOnly: boolean): Promise<boolean | string> {
	const result = await redis.eval(readForDispatch, 3, `notificationTimeline:${row.recipient}`, followCutoffKey(row.sender),
		`latestReadNotification:${row.recipient}`, row.createdAt, row.streamId, row.data, unreadOnly ? '1' : '0');
	return typeof result === 'string' ? result : result === 1;
}
