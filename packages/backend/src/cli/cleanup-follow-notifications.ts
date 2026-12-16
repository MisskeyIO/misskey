/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { followCutoffKey, followDispatchWindowMs, followWriteLifetimeMs } from '@/misc/follow-notification.js';
import type { Redis } from 'ioredis';
import type { FileHandle } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';

const timelinePrefix = 'notificationTimeline:';
const pvExclusionsKey = 'explore:pvExclusions';
const pvExclusionMs = 12 * 60 * 60 * 1000;
const scanCount = 256;
const rangeCount = 128;
const deleteBatchSize = 32;
const deleteBatchMs = 250;
const redisWriteWindowMs = 1000;
const maxSequence = '18446744073709551615';

const dataDecoder = new TextDecoder('utf-8', { fatal: true });

const decodeNotification = String.raw`
	local function decodeNotification(data)
		if string.sub(data, 1, 3) == '\239\187\191' then data = string.sub(data, 4) end
		local ok, notification = pcall(cjson.decode, data)
		if ok and type(notification) == 'table' and type(notification.type) == 'string' then
			return notification
		end
	end
	-- Node validates createdAt on the original bytes. Only legacy entries need the ID time.
	local function withinStreamCutoff(notification, id, cutoff)
		if notification.createdAt ~= nil then return true end
		local ms = string.match(id, '^(%d+)-%d+$')
		return ms and tonumber(ms) <= tonumber(cutoff)
	end
`;

const scanNotificationPage = `
	${decodeNotification}
	local lower, upper, count, target, includeBackup = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4], ARGV[5] == '1'
	local rows = redis.call('XRANGE', KEYS[1], lower, upper, 'COUNT', count)
	local malformed, candidates = 0, {}
	for _, row in ipairs(rows) do
		local fields = row[2]
		local dataIndex
		for i = 1, #fields, 2 do
			if fields[i] == 'data' then
				if dataIndex then
					dataIndex = nil
					break
				end
				dataIndex = i + 1
			end
		end
		local notification = dataIndex and decodeNotification(fields[dataIndex])
		if not notification then
			malformed = malformed + 1
		elseif notification.type == 'follow' and notification.notifierId == target and withinStreamCutoff(notification, row[1], ARGV[6]) then
			if includeBackup then
				candidates[#candidates + 1] = { row[1], fields, dataIndex - 1 }
			else
				candidates[#candidates + 1] = { fields[dataIndex] }
			end
		end
	end
	local lastId = #rows == count and rows[#rows][1] or ''
	if lastId ~= '' and upper == '+' then
		-- Bound later pages to this stream's original tail, including IDs retried after the cutoff.
		local tail = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
		return { lastId, malformed, candidates, tail[1][1] }
	end
	return { lastId, malformed, candidates }
`;

const checkWriteDeadline = `
	local now = redis.call('TIME')
	local nowMs = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
	if nowMs >= tonumber(ARGV[#ARGV]) then return -1 end
	if redis.call('EXISTS', KEYS[#KEYS]) == 1 then return -2 end
`;

const deleteIfUnchanged = `
	${decodeNotification}
	local id, target = ARGV[1], ARGV[2]
	if not string.match(id, '^%d+-%d+$') then return 0 end
	local rows = redis.call('XRANGE', KEYS[1], id, id, 'COUNT', 1)
	if #rows == 0 then return 0 end
	local fields = rows[1][2]
	if rows[1][1] ~= id or #fields ~= #ARGV - 4 then return 0 end
	local data
	for i = 1, #fields, 2 do
		if fields[i] ~= ARGV[i + 3] or fields[i + 1] ~= ARGV[i + 4] then return 0 end
		if fields[i] == 'data' then
			if data then return 0 end
			data = fields[i + 1]
		end
	end
	if not data then return 0 end
	local notification = decodeNotification(data)
	if not notification or notification.type ~= 'follow' or notification.notifierId ~= target then return 0 end
	if not withinStreamCutoff(notification, id, ARGV[3]) then return 0 end
	${checkWriteDeadline}
	return redis.call('XDEL', KEYS[1], id)
`;

const startCleanup = `
	${checkWriteDeadline}
	local key, target = KEYS[1], ARGV[1]
	local previous = redis.call('GET', KEYS[2])
	local cutoff = ARGV[4]
	if previous and tonumber(previous) > tonumber(cutoff) then cutoff = previous end
	redis.call('ZREMRANGEBYSCORE', key, '-inf', ARGV[2])
	local current = redis.call('ZSCORE', key, target)
	if not current or tonumber(current) < tonumber(ARGV[3]) then
		redis.call('ZADD', key, ARGV[3], target)
	end
	local latest = redis.call('ZREVRANGE', key, 0, 0, 'WITHSCORES')
	local registered = redis.call('PEXPIREAT', key, latest[2])
	if registered == 1 then
		-- Bound retention while covering an app clock ahead of the Redis clock.
		local ttl = math.max(0, tonumber(cutoff) - nowMs) + ${followWriteLifetimeMs}
		redis.call('SET', KEYS[2], cutoff, 'PX', ttl)
	end
	return registered
`;

export interface CleanupOptions {
	userId: string;
	cutoffMs: number;
	backupPath?: string;
}

interface CleanupTarget {
	host: string | null;
	inRecovery: boolean;
	hasFollowing: boolean;
	hasFollowers: boolean;
}

interface CleanupDatabase {
	createQueryRunner(mode: 'master'): {
		query(sql: string, parameters: string[]): Promise<CleanupTarget[]>;
		startTransaction(isolation: 'READ COMMITTED'): Promise<void>;
		commitTransaction(): Promise<void>;
		rollbackTransaction(): Promise<void>;
		release(): Promise<void>;
	};
}

interface Counts {
	matched: number;
	malformed: number;
}

interface ApplyCounts extends Counts {
	deleted: number;
	changedOrMissing: number;
	remaining: number;
	malformedRemaining: number;
}

interface NotificationBackup {
	readonly file: FileHandle;
	readonly bytes: number;
	readonly lines: number;
}

interface BackupEntry {
	key: string;
	id: string;
	fields: string[];
}

export class CleanupFollowNotificationsError extends Error {
	constructor(message: string, public readonly counts?: ApplyCounts) {
		super(message);
	}
}

export const cleanupFollowNotificationsUsage = 'cleanup-follow-notifications --user-id ID --cutoff YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:MM) [--apply --confirm-user-id ID --backup NEW_FILE]';

function parseTimestamp(value: string, maxFractionDigits = Infinity): number {
	const parts = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
	if (parts?.[0] !== value || (parts.at(1)?.length ?? 0) > maxFractionDigits) return Number.NaN;

	// Date.parse can normalize invalid calendar dates and 24:00 to another day.
	const wallTime = value.slice(0, 19);
	const localMs = Date.parse(wallTime + 'Z');
	if (!Number.isFinite(localMs) || new Date(localMs).toISOString().slice(0, 19) !== wallTime) return Number.NaN;
	// The cutoff is inclusive and has millisecond precision. Keep later fractions outside it.
	const subMillisecond = parts.at(1)?.slice(3) ?? '';
	return Date.parse(value) + (/[1-9]/.test(subMillisecond) ? 1 : 0);
}

export function parseCleanupFollowNotificationsArgs(args: string[], now = Date.now()): CleanupOptions {
	let parsed;
	try {
		parsed = parseArgs({
			args,
			tokens: true,
			options: {
				'user-id': { type: 'string' },
				cutoff: { type: 'string' },
				apply: { type: 'boolean' },
				'confirm-user-id': { type: 'string' },
				backup: { type: 'string' },
			},
		});
	} catch {
		throw new CleanupFollowNotificationsError('Invalid arguments for cleanup-follow-notifications.');
	}

	const { values, tokens } = parsed;
	const flags = tokens.filter(token => token.kind === 'option');
	if (new Set(flags.map(token => token.name)).size !== flags.length) {
		throw new CleanupFollowNotificationsError('Each option must be specified only once.');
	}

	const userId = values['user-id'];
	if (!userId || !/^[a-z0-9]{1,32}$/i.test(userId)) {
		throw new CleanupFollowNotificationsError('Specify the local account ID with --user-id.');
	}

	const cutoffMs = parseTimestamp(values.cutoff ?? '', 3);
	if (!Number.isFinite(cutoffMs) || cutoffMs < 0 || cutoffMs > now) {
		throw new CleanupFollowNotificationsError('Specify a valid --cutoff with seconds and an explicit timezone, at or before the current time.');
	}

	if (values.apply) {
		if (values['confirm-user-id'] !== userId || !values.backup?.trim()) {
			throw new CleanupFollowNotificationsError('Apply requires a matching --confirm-user-id and a new --backup path.');
		}
		return { userId, cutoffMs, backupPath: resolve(values.backup) };
	}
	if (values['confirm-user-id'] !== undefined || values.backup !== undefined) {
		throw new CleanupFollowNotificationsError('--confirm-user-id and --backup require --apply.');
	}
	return { userId, cutoffMs };
}

async function confirmTarget(db: CleanupDatabase, userId: string, apply?: () => Promise<void>): Promise<void> {
	const runner = db.createQueryRunner('master');
	let inTransaction = false;
	try {
		if (apply) {
			await runner.startTransaction('READ COMMITTED');
			inTransaction = true;
			// Both following foreign keys need KEY SHARE on this row. Lock it first, then
			// check in a fresh snapshot so an insertion that we waited for is visible.
			const locked = await runner.query('SELECT 1 FROM "user" WHERE "id" = $1 FOR UPDATE', [userId]);
			if (locked.length !== 1) throw new CleanupFollowNotificationsError('The target must be an existing local account.');
		}
		const targets = await runner.query(`
			SELECT "host", pg_catalog.pg_is_in_recovery() AS "inRecovery",
				EXISTS (SELECT 1 FROM "following" WHERE "followerId" = $1) AS "hasFollowing",
				EXISTS (SELECT 1 FROM "following" WHERE "followeeId" = $1) AS "hasFollowers"
			FROM "user" WHERE "id" = $1
		`, [userId]);
		const target = targets.at(0);
		if (target?.host !== null) {
			throw new CleanupFollowNotificationsError('The target must be an existing local account.');
		}
		if (target.inRecovery !== false) {
			throw new CleanupFollowNotificationsError('Unable to confirm the database primary.');
		}
		if (target.hasFollowing !== false || target.hasFollowers !== false) {
			throw new CleanupFollowNotificationsError('The target must have zero following and follower rows on the database primary.');
		}
		if (apply) {
			await apply();
			await runner.commitTransaction();
		}
	} catch (error) {
		if (inTransaction) await runner.rollbackTransaction();
		throw error;
	} finally {
		await runner.release();
	}
}

function readCandidateTimestamp(data: Buffer, target: string): number | null {
	let notification: unknown;
	try {
		notification = JSON.parse(dataDecoder.decode(data));
	} catch {
		return Number.NaN;
	}
	if (!notification || typeof notification !== 'object' || !('type' in notification) || typeof notification.type !== 'string') return Number.NaN;
	if (notification.type !== 'follow' || !('notifierId' in notification) || notification.notifierId !== target) return null;
	if (!('createdAt' in notification)) return 0;
	return typeof notification.createdAt === 'string' ? parseTimestamp(notification.createdAt) : Number.NaN;
}

type NotificationCandidate = [data: Buffer] | [id: Buffer, fields: Buffer[], dataOffset: number];
type NotificationPage = [lastId: Buffer, malformed: number, candidates: NotificationCandidate[], tail?: Buffer];

async function readNotificationPage(
	redis: Redis,
	scriptId: string,
	key: string,
	lower: string,
	upper: string,
	options: CleanupOptions,
	includeBackup: boolean,
): Promise<NotificationPage> {
	const args = [key, lower, upper, rangeCount, options.userId, includeBackup ? '1' : '0', options.cutoffMs];
	try {
		return await redis.callBuffer('evalsha', scriptId, 1, ...args) as NotificationPage;
	} catch (error) {
		if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;
		return await redis.callBuffer('eval', scanNotificationPage, 1, ...args) as NotificationPage;
	}
}

async function* notificationKeys(redis: Redis, scratch: DatabaseSync, signal: AbortSignal) {
	// SCAN can repeat keys. Keep exact counts using a disk-backed set with a bounded page cache.
	scratch.exec('DELETE FROM scanned');
	const addKey = scratch.prepare('INSERT OR IGNORE INTO scanned VALUES (?)');
	const keyPrefix = redis.options.keyPrefix ?? '';
	const physicalPrefix = keyPrefix + timelinePrefix;
	const pattern = physicalPrefix.replace(/[\\*?[\]]/g, String.raw`\$&`) + '*';

	let cursor = '0';
	do {
		signal.throwIfAborted();
		const [nextCursor, physicalKeys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', scanCount);
		cursor = nextCursor;
		for (const physicalKey of physicalKeys) {
			if (!physicalKey.startsWith(physicalPrefix) || addKey.run(physicalKey).changes === 0) continue;
			// SCAN returns physical keys. ioredis prefixes EVAL key arguments.
			yield physicalKey.slice(keyPrefix.length);
		}
		if (cursor !== '0') await setTimeout(5, undefined, { signal });
	} while (cursor !== '0');
}

function nextStreamId(last: string, upper: string): string | undefined {
	if (!last || last === upper) return undefined;
	// Use an inclusive successor to support both Redis and Dragonfly without rounding the sequence.
	const separator = last.indexOf('-');
	const ms = last.slice(0, separator);
	const sequence = last.slice(separator + 1);
	return sequence === maxSequence ? `${BigInt(ms) + 1n}-0` : `${ms}-${BigInt(sequence) + 1n}`;
}

async function* notificationPages(
	redis: Redis,
	options: CleanupOptions,
	signal: AbortSignal,
	scratch: DatabaseSync,
	includeBackup: boolean,
) {
	signal.throwIfAborted();
	const scriptId = await redis.script('LOAD', scanNotificationPage);
	if (typeof scriptId !== 'string' || !scriptId) {
		throw new CleanupFollowNotificationsError('Redis did not return a script identifier.');
	}
	for await (const key of notificationKeys(redis, scratch, signal)) {
		let upper = '+';
		let lower: string | undefined = '-';
		while (lower !== undefined) {
			signal.throwIfAborted();
			const [lastId, malformed, candidates, tail] = await readNotificationPage(redis, scriptId, key, lower, upper, options, includeBackup);
			if (tail) upper = tail.toString();
			yield { key, malformed, candidates };
			lower = nextStreamId(lastId.toString(), upper);
		}
	}
}

function matchCandidate(candidate: NotificationCandidate, options: CleanupOptions): 'matched' | 'malformed' | null {
	const data = candidate.length === 1 ? candidate[0] : candidate[1][candidate[2]];
	const createdAt = readCandidateTimestamp(data, options.userId);
	if (createdAt === null || createdAt > options.cutoffMs) return null;
	return Number.isNaN(createdAt) ? 'malformed' : 'matched';
}

async function scanNotifications(
	redis: Redis,
	options: CleanupOptions,
	signal: AbortSignal,
	scratch: DatabaseSync,
	onMatch?: (entry: BackupEntry) => Promise<void>,
): Promise<Counts> {
	const counts = { matched: 0, malformed: 0 };
	for await (const { key, malformed, candidates } of notificationPages(redis, options, signal, scratch, !!onMatch)) {
		counts.malformed += malformed;
		for (const candidate of candidates) {
			signal.throwIfAborted();
			const result = matchCandidate(candidate, options);
			if (result === null) continue;
			counts[result]++;
			if (result === 'matched' && onMatch && candidate.length === 3) {
				const [id, fields] = candidate;
				await onMatch({ key, id: id.toString(), fields: fields.map(field => field.toString('base64')) });
			}
		}
	}
	return counts;
}

function stageError(error: unknown, stage: string, signal: AbortSignal): never {
	if (error instanceof CleanupFollowNotificationsError || signal.aborted) throw error;
	throw new CleanupFollowNotificationsError(`Follow notification cleanup failed while ${stage}.`);
}

// A PostgreSQL disconnect releases the row lock. Use a separate connection so
// cancellation can reach Redis ahead of a write queued on the original socket.
// Neither this nor a timeout can undo a script that has already executed.
async function cancelPendingWrite(redis: Redis, key: string): Promise<void> {
	const cancellation = redis.duplicate({
		lazyConnect: true,
		connectTimeout: redisWriteWindowMs,
		commandTimeout: redisWriteWindowMs,
		retryStrategy: () => null,
		sentinelRetryStrategy: () => null,
	});
	cancellation.on('error', () => {});
	try {
		await cancellation.set(key, '1', 'PX', redisWriteWindowMs);
	} finally {
		cancellation.disconnect();
	}
}

// Use the same server clock here and inside Lua. A client timeout alone does
// not cancel an EVAL that is still queued on the socket.
async function prepareRedisWrite(redis: Redis, signal: AbortSignal) {
	signal.throwIfAborted();
	const [seconds, microseconds] = await redis.time();
	const expiresAt = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000) + redisWriteWindowMs;
	if (!Number.isSafeInteger(expiresAt)) throw new CleanupFollowNotificationsError('Invalid Redis server time.');
	// Count from receipt, after Redis sampled TIME. Elapsed time is monotonic
	// even if the operator's wall clock is adjusted while the request is pending.
	const releaseAfter = performance.now() + redisWriteWindowMs + 1;
	const cancellationKey = 'followCleanupAborted:' + randomUUID();
	return async (script: string, keys: string[], ...args: (string | number | Buffer)[]) => {
		signal.throwIfAborted();
		let cancellation: Promise<void> | undefined;
		using _abort = addAbortListener(signal, () => {
			// The caller still reports an uncertain outcome if revocation fails.
			cancellation = cancelPendingWrite(redis, cancellationKey).catch(() => {});
		});
		let result: unknown;
		try {
			result = await redis.eval(script, keys.length + 1, ...keys, cancellationKey, ...args, expiresAt);
		} catch (error) {
			// Keep the primary lock until the server-side deadline on an uncertain
			// outcome. An interrupt must not cancel this wait either.
			const remaining = Math.ceil(releaseAfter - performance.now());
			if (remaining > 0) await setTimeout(remaining);
			throw error;
		} finally {
			if (cancellation) await cancellation;
		}
		signal.throwIfAborted();
		if (result === -2) throw new CleanupFollowNotificationsError('The Redis write was cancelled. Check remaining notifications before retrying.');
		if (result === -1) throw new CleanupFollowNotificationsError('The Redis write deadline expired. Check remaining notifications before retrying.');
		return result;
	};
}

async function checkBackup(backup: NotificationBackup) {
	// The read stream may already have buffered the entire deleted file.
	const { size, nlink } = await backup.file.stat();
	if (nlink === 0 || size < backup.bytes) {
		throw new CleanupFollowNotificationsError('The notification backup was removed or truncated.');
	}
}

async function deleteBackedUpNotifications(
	redis: Redis,
	db: CleanupDatabase,
	options: CleanupOptions,
	signal: AbortSignal,
	backup: NotificationBackup,
	scratch: DatabaseSync,
): Promise<{ deleted: number; changedOrMissing: number }> {
	let deleted = 0;
	let changedOrMissing = 0;
	if (!backup.lines) return { deleted, changedOrMissing };

	const getDigest = scratch.prepare('SELECT digest FROM backup_lines WHERE line = ?');
	// Read only the original bytes and check each line against the private snapshot before using it.
	const input = backup.file.createReadStream({ start: 0, end: backup.bytes - 1, autoClose: false });
	let stage = 'reading the notification backup';
	const batch: BackupEntry[] = [];

	async function flush() {
		let index = 0;
		// Only take the row lock after reading and checking the batch contents.
		while (index < batch.length) {
			signal.throwIfAborted();
			stage = 'checking the notification backup before deletion';
			await checkBackup(backup);
			stage = 'rechecking the target before notification deletion';
			await confirmTarget(db, options.userId, async () => {
				const deadline = performance.now() + deleteBatchMs;
				const write = await prepareRedisWrite(redis, signal);
				do {
					// A lock wait or the previous write may have outlived the backup.
					stage = 'checking the notification backup before deletion';
					await checkBackup(backup);
					stage = 'deleting a backed-up notification in Redis';
					const { key, id, fields } = batch[index++];
					const removed = await write(
						deleteIfUnchanged, [key], id, options.userId, options.cutoffMs,
						...fields.map(field => Buffer.from(field, 'base64')),
					);
					if (removed === 1) deleted++;
					else if (removed === 0) changedOrMissing++;
					else throw new CleanupFollowNotificationsError('Unexpected response while deleting a backed-up notification.');
				} while (index < batch.length && performance.now() < deadline);
				stage = 'releasing the database lock after notification deletion';
			});
		}
		batch.length = 0;
	}

	try {
		using entries = createInterface({ input, crlfDelay: Infinity });
		for await (const line of entries) {
			signal.throwIfAborted();
			stage = 'reading the notification backup';
			const expected = getDigest.get(deleted + changedOrMissing + batch.length)?.digest;
			if (!(expected instanceof Uint8Array) || !createHash('sha256').update(line).digest().equals(expected)) {
				throw new CleanupFollowNotificationsError('The notification backup changed after it was written.');
			}
			batch.push(JSON.parse(line));
			if (batch.length === deleteBatchSize) await flush();
		}
		if (deleted + changedOrMissing + batch.length !== backup.lines) {
			throw new CleanupFollowNotificationsError('Could not read all backed-up notifications.');
		}
		await flush();
	} catch (error) {
		stageError(error, stage, signal);
	} finally {
		input.destroy();
	}
	return { deleted, changedOrMissing };
}

export async function cleanupFollowNotifications(
	redis: Redis,
	db: CleanupDatabase,
	options: CleanupOptions,
	signal: AbortSignal,
): Promise<Counts | ApplyCounts> {
	let stage = 'checking the target on the database primary';
	let scratchDir: string | undefined;
	try {
		signal.throwIfAborted();
		await confirmTarget(db, options.userId);

		stage = 'opening temporary scan storage';
		const { DatabaseSync } = await import('node:sqlite');
		scratchDir = await mkdtemp(join(tmpdir(), 'misskey-notification-cleanup-'));
		using scratch = new DatabaseSync(join(scratchDir, 'cleanup.sqlite'));
		scratch.exec('PRAGMA journal_mode = OFF; PRAGMA cache_size = -2048; CREATE TABLE scanned (key TEXT PRIMARY KEY) WITHOUT ROWID');
		stage = 'scanning notification streams in Redis';
		if (!options.backupPath) return await scanNotifications(redis, options, signal, scratch);

		// Snapshot all candidates and make the new file durable before touching Redis.
		stage = 'creating a new backup file';
		await using backup = await open(options.backupPath, 'wx+', 0o600);
		await backup.chmod(0o600);
		scratch.exec('CREATE TABLE backup_lines (line INTEGER PRIMARY KEY, digest BLOB NOT NULL)');
		const addDigest = scratch.prepare('INSERT INTO backup_lines VALUES (?, ?)');
		let backupLines = 0;
		let backupBytes = 0;
		stage = 'scanning notification streams for the backup';
		const counts = await scanNotifications(redis, options, signal, scratch, async entry => {
			const line = JSON.stringify(entry);
			const bytes = Buffer.from(line + '\n');
			stage = 'writing the notification backup';
			addDigest.run(backupLines, createHash('sha256').update(line).digest());
			await backup.writeFile(bytes);
			backupLines++;
			backupBytes += bytes.length;
			stage = 'scanning notification streams for the backup';
		});
		if (backupLines !== counts.matched) {
			throw new CleanupFollowNotificationsError('Could not write all matching notifications to the backup.');
		}
		stage = 'syncing the notification backup and its directory';
		await backup.sync();
		{
			await using directory = await open(dirname(options.backupPath), 'r');
			await directory.sync();
		}

		const snapshot = { file: backup, bytes: backupBytes, lines: backupLines };
		stage = 'rechecking the target on the database primary';
		signal.throwIfAborted();
		await confirmTarget(db, options.userId, async () => {
			signal.throwIfAborted();
			stage = 'setting the PV exclusion in Redis';
			const write = await prepareRedisWrite(redis, signal);
			await checkBackup(snapshot);
			const now = Date.now();
			const keys = [pvExclusionsKey, followCutoffKey(options.userId)];
			if (await write(startCleanup, keys, options.userId, now, now + pvExclusionMs, options.cutoffMs) !== 1) {
				throw new CleanupFollowNotificationsError('Could not set the PV exclusion expiration.');
			}
			stage = 'releasing the database lock after PV exclusion';
		});

		// After registering the cutoff, new dispatch checks for these rows fail.
		// Let pre-existing decisions expire outside the database transaction.
		if (backupLines > 0) {
			stage = 'waiting for pending follow deliveries';
			await setTimeout(followDispatchWindowMs, undefined, { signal });
		}
		stage = 'reading the notification backup';
		const { deleted, changedOrMissing } = await deleteBackedUpNotifications(
			redis, db, options, signal, snapshot, scratch,
		);

		stage = 'verifying remaining notifications in Redis';
		const remaining = await scanNotifications(redis, options, signal, scratch);
		const summary = { ...counts, deleted, changedOrMissing, remaining: remaining.matched, malformedRemaining: remaining.malformed };
		if (summary.remaining !== 0) {
			throw new CleanupFollowNotificationsError('Matching notifications remain after apply.', summary);
		}
		stage = 'verifying the final follow counts';
		signal.throwIfAborted();
		await confirmTarget(db, options.userId);
		return summary;
	} catch (error) {
		return stageError(error, stage, signal);
	} finally {
		if (scratchDir) await rm(scratchDir, { recursive: true, force: true });
	}
}
