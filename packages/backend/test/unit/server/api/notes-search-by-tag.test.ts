/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ok } from 'node:assert/strict';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import { QueryService } from '@/core/QueryService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { MiBlocking } from '@/models/Blocking.js';
import { MiHashtag } from '@/models/Hashtag.js';
import { MiMuting } from '@/models/Muting.js';
import { MiNote } from '@/models/Note.js';
import { MiUser } from '@/models/User.js';
import SearchByTag from '@/server/api/endpoints/notes/search-by-tag.js';
import type { paramDef } from '@/server/api/endpoints/notes/search-by-tag.js';
import type { Packed, SchemaType } from '@/misc/json-schema.js';
import type { MiMeta } from '@/models/Meta.js';
import type { MiLocalUser } from '@/models/User.js';
import type { TestingModule } from '@nestjs/testing';
import type { DataSource } from 'typeorm';

describe('notes/search-by-tag のDB取得', () => {
	let app: TestingModule | undefined;
	let db: DataSource;
	let endpoint: SearchByTag;
	let noteEntityService: NoteEntityService;
	let meta: MiMeta;
	let ids: IdService;
	const userId = 'user-1';
	const recentWindowSize = 16_384;
	const extendedWindowSize = 65_536;
	const boundaryTime = Date.UTC(2024, 0, 1);
	let oldIds: string[];
	let boundaryId: string;
	let recentSparseIds: string[];
	let baseNoteCount: number;

	async function insertFillerNotes(fillerIds: string[]) {
		await db.query(`
			INSERT INTO "note" ("id", "userId", "visibility", "tags")
			SELECT id, $2, 'public', '{}' FROM unnest($1::varchar[]) AS ids(id)
		`, [fillerIds, userId]);
	}

	beforeAll(async () => {
		app = await Test.createTestingModule({ imports: [GlobalModule, CoreModule] }).compile();
		await app.init();
		db = app.get(DI.db);
		noteEntityService = app.get(NoteEntityService);
		endpoint = new SearchByTag(app.get(DI.notesRepository), noteEntityService, app.get(QueryService));
		meta = app.get(DI.meta);
		ids = app.get(IdService);
		oldIds = Array.from({ length: 11 }, (_, i) => ids.gen(boundaryTime - (11 - i) * 1000));
		boundaryId = ids.gen(boundaryTime);
		const latestId = ids.gen(boundaryTime + (recentWindowSize - 1) * 1000);
		const hiddenId = ids.gen(boundaryTime - 10_500);
		const fillerIds = Array.from({ length: recentWindowSize - 2 }, (_, i) => ids.gen(boundaryTime + (i + 1) * 1000));
		recentSparseIds = [latestId, ...fillerIds.splice(-8).reverse()];

		await db.getRepository(MiUser).insert({ id: userId, username: userId, usernameLower: userId });
		await insertFillerNotes(fillerIds);
		const taggedNotes = [
			...oldIds.map((id, i) => ({ id, tags: i === 0 ? ['tag-sparse', 'tag-rare', 'tag-with-hidden'] : ['tag-sparse'] })),
			{ id: hiddenId, visibility: 'specified' as const, tags: ['tag-with-hidden'] },
			{ id: boundaryId, tags: ['tag-dense'] },
			...recentSparseIds.slice(1).map(id => ({ id, tags: ['tag-sparse', 'tag-with-hidden'] })),
			{ id: latestId, tags: ['tag-dense', 'tag-sparse', 'tag-with-hidden'] },
		];
		await db.getRepository(MiNote).insert(taggedNotes.map(note => ({ userId, visibility: 'public' as const, text: 'test note', ...note })));
		baseNoteCount = fillerIds.length + taggedNotes.length;
	});

	afterAll(async () => {
		await app?.close();
	});

	async function expectSearch(
		params: Partial<SchemaType<typeof paramDef>>,
		expectedIds: string[],
		paths: ('recent' | 'extended' | 'fallback' | 'legacy')[],
		viewer: MiLocalUser | null = null,
	) {
		const sql = vi.spyOn(db.logger, 'logQuery');
		const packMany = vi.spyOn(noteEntityService, 'packMany');
		let reads: typeof sql.mock.calls;
		try {
			const notes: Packed<'Note'>[] = await endpoint.exec(params, viewer, null);
			expect(notes.map(note => note.id)).toEqual(expectedIds);
			expect(packMany).toHaveBeenCalledTimes(1);
			expect(packMany.mock.calls[0][0].map(note => note.id)).toEqual(expectedIds);
			reads = sql.mock.calls.filter(([statement]) => statement.includes('FROM "note" "note"') || statement.includes('FROM "hashtag"'));
		} finally {
			packMany.mockRestore();
			sql.mockRestore();
		}
		expect(reads).toHaveLength(paths.length);
		for (const [index, path] of paths.entries()) {
			const [statement] = reads[index];
			const candidateLimit = statement.match(/\bORDER BY "?candidate"?\."?id"? DESC LIMIT (\d+)\s*\)/i)?.[1];
			const windowSize = { recent: recentWindowSize, extended: extendedWindowSize, fallback: undefined, legacy: undefined }[path];
			expect(candidateLimit).toBe(windowSize?.toString());
			const idJoin = statement.match(/\bON\s+"?note"?\."?id"?\s*=\s*ANY\(ARRAY\["?tagged"?\."?id"?\]\)(?:\s+AND\s+(\$\d+)\s*<@\s*"?tagged"?\."?tags"?)?(?=\s|$)/i);
			expect(idJoin !== null).toBe(path !== 'legacy');
			expect(idJoin?.[1] !== undefined).toBe(windowSize !== undefined);
			const recentLimit = statement.match(/\bORDER BY "?tagged"?\."?id"? DESC LIMIT (\d+)$/i)?.[1];
			expect(recentLimit).toBe(windowSize === undefined ? undefined : String(params.limit ?? 10));

			expect(statement.includes('FROM "hashtag"')).toBe(path === 'recent');
			if (path === 'recent') {
				const hashtagUsers = statement.match(/\bEXISTS\s*\(\s*SELECT 1 FROM "hashtag"\s+WHERE\s+"name"\s*=\s*ANY\(CAST\((\$\d+) AS varchar\[\]\)\)\s+AND\s+"mentionedUsersCount"\s*>=\s*500\s*\)/i);
				expect(hashtagUsers?.[1]).toBe(idJoin?.[1]);
			}
			expect(/\bORDER BY "?tagged"?\."?sort_key"? DESC\b/i.test(statement)).toBe(path === 'fallback');
			if (path === 'fallback') {
				expect(statement).toMatch(/\bWHERE\s+\(?\$\d+\s*<@\s*"?candidate"?\."?tags"?\)?\s+ORDER BY "?sort_key"? DESC\s*\)/i);
				expect(statement).toMatch(new RegExp(`ORDER BY "?tagged"?\\."?sort_key"? DESC LIMIT ${params.limit ?? 10}$`, 'i'));
			}
		}
		return reads;
	}

	test('最新16384件目を含めてページが埋まれば1回で取得する', async () => {
		await expectSearch({ tag: 'tag-dense', limit: 2 }, [recentSparseIds[0], boundaryId], ['recent']);
	});

	test('直近に9件あり、10件目が範囲の直後なら全期間から新着順で補う', async () => {
		await expectSearch({ tag: 'tag-sparse' }, [...recentSparseIds, oldIds[oldIds.length - 1]], ['recent', 'fallback']);
	});

	test('上限の limit=100 で直近だけでは足りなければ全期間の一致を新着順で返す', async () => {
		await expectSearch({ tag: 'tag-sparse', limit: 100 }, [...recentSparseIds, ...[...oldIds].reverse()], ['recent', 'fallback']);
	});

	test('古い候補に不可視の投稿があっても公開投稿で10件揃える', async () => {
		await expectSearch({ tag: 'tag-with-hidden' }, [...recentSparseIds, oldIds[0]], ['recent', 'fallback']);
	});

	test('limit=1 で直近に一致する投稿があれば1回で取得する', async () => {
		await expectSearch({ tag: 'tag-sparse', limit: 1 }, [recentSparseIds[0]], ['recent']);
	});

	test('limit=1 で一致する投稿が直近より古ければ全期間から取得する', async () => {
		await expectSearch({ tag: 'tag-rare', limit: 1 }, [oldIds[0]], ['recent', 'fallback']);
	});

	test('全期間に一致する投稿がなければ空の配列を返す', async () => {
		await expectSearch({ tag: 'tag-missing' }, [], ['recent', 'fallback']);
	});

	test('query 配列は従来のAND・OR条件で全期間を1回検索する', async () => {
		await expectSearch({ query: [['tag-dense', 'tag-sparse'], ['tag-rare']] }, [recentSparseIds[0], oldIds[0]], ['legacy']);
	});

	test.each([
		{ condition: '単一タグ', params: { tag: '100％' } },
		{ condition: 'AND条件', params: { query: [['tag-dense', '100％']] } },
		{ condition: 'OR条件', params: { query: [['tag-dense'], ['100％']] } },
		{ condition: 'query 併記時の tag', params: { tag: '100％', query: [['tag-dense']] } },
	])('$condition に正規化後の検索対象外タグがあればSQLも packMany も呼ばずに空配列を返す', async ({ params }) => {
		const sql = vi.spyOn(db.logger, 'logQuery');
		const packMany = vi.spyOn(noteEntityService, 'packMany');
		try {
			await expect(endpoint.exec(params, null, null)).resolves.toEqual([]);
			expect(sql).not.toHaveBeenCalled();
			expect(packMany).not.toHaveBeenCalled();
		} finally {
			packMany.mockRestore();
			sql.mockRestore();
		}
	});

	test.each(['sinceId', 'untilId', 'sinceDate', 'untilDate'] as const)('%s で従来の範囲と並び順で1回取得する', async cursor => {
		const cursors = {
			sinceId: oldIds[0],
			untilId: boundaryId,
			sinceDate: boundaryTime - 10_500,
			untilDate: boundaryTime - 500,
		};
		const expectedIds = cursor.startsWith('since') ? oldIds.slice(1, 3) : oldIds.slice(-2).reverse();
		await expectSearch({ tag: 'tag-sparse', [cursor]: cursors[cursor], limit: 2 }, expectedIds, ['legacy']);
	});

	test('初回ページはホストの除外条件を配列1個で渡し、古い投稿を補充する', async () => {
		const users = db.getRepository(MiUser);
		const notes = db.getRepository(MiNote);
		const tag = 'tag-host-filter';
		const extraTag = 'tag-host-query';
		const tags = [tag, extraTag];
		const blockedHost = 'sample.invalid';
		const secondBlockedHost = 'other.invalid';
		const exact = { id: 'user-2', host: blockedHost };
		const subdomain = { id: 'user-3', host: `sub.${blockedHost}` };
		const uppercase = { id: 'user-4', host: secondBlockedHost.toUpperCase() };
		const similar = { id: 'user-5', host: `not${blockedHost}` };
		const literal = { id: 'user-6', host: 'notsampl_.invalid' };
		const remoteUsers = [exact, subdomain, uppercase, similar, literal];

		const recentId = (offset: number) => ids.gen(boundaryTime + (recentWindowSize + offset) * 1000);
		const local = 'user-1';
		const oldRemote = { id: ids.gen(boundaryTime - 14_000), userId: similar.id, userHost: similar.host };
		const oldLocal = { id: ids.gen(boundaryTime - 13_000), userId: local, tags };
		const oldBlocked = { id: ids.gen(boundaryTime - 12_000), userId: exact.id, userHost: exact.host, tags };
		const localNote = { id: recentId(0), userId: local };
		const similarNote = { id: recentId(1), userId: similar.id, userHost: similar.host, tags };
		const exactNote = { id: recentId(6), userId: exact.id, userHost: exact.host, tags };
		const subdomainNote = { id: recentId(5), userId: subdomain.id, userHost: subdomain.host, tags };
		const uppercaseNote = { id: recentId(4), userId: uppercase.id, userHost: uppercase.host, tags };
		const reply = { id: recentId(3), userId: local, replyId: exactNote.id, replyUserId: exact.id, replyUserHost: exact.host, tags };
		const renote = { id: recentId(2), userId: local, renoteId: subdomainNote.id, renoteUserId: subdomain.id, renoteUserHost: subdomain.host, tags };
		const recentNotes = [exactNote, subdomainNote, uppercaseNote, reply, renote, similarNote, localNote];
		const fixtures = [...recentNotes, oldBlocked, oldLocal, oldRemote];
		const literalNote = { id: recentId(7), userId: literal.id, userHost: literal.host, tags, text: 'test note' };

		const previousHosts = meta.blockedHosts;
		await users.insert(remoteUsers.map(user => ({
			...user, username: user.id, usernameLower: user.id, uri: `https://${user.host}/users/${user.id}`,
		})));
		try {
			await notes.insert(fixtures.map(note => ({ tags: [tag], visibility: 'public', text: 'test note', ...note })));

			meta.blockedHosts = [];
			const [[unblockedQuery]] = await expectSearch({ tag, limit: recentNotes.length }, recentNotes.map(note => note.id), ['recent']);
			expect(unblockedQuery).not.toMatch(/\bNOT ILIKE ALL\b/i);

			meta.blockedHosts = [blockedHost, secondBlockedHost];
			const patterns = [blockedHost, `%.${blockedHost}`, secondBlockedHost, `%.${secondBlockedHost}`];
			await expectSearch({ tag, limit: 2 }, [similarNote.id, localNote.id], ['recent']);
			const firstPage = await expectSearch(
				{ tag, limit: 4 },
				[similarNote.id, localNote.id, oldLocal.id, oldRemote.id],
				['recent', 'fallback'],
			);
			for (const [statement, parameters] of firstPage) {
				const indexes = Array.from(statement.matchAll(/NOT ILIKE ALL\(\(SELECT CAST\(\$(\d+) AS text\[\]\)\)::text\[\]\)/gi), match => Number(match[1]) - 1);
				expect(indexes).toHaveLength(3);
				expect(new Set(indexes).size).toBe(1);
				ok(Array.isArray(parameters));
				expect(parameters[indexes[0]]).toEqual(patterns);
				expect(parameters.filter(value => Array.isArray(value) && value.includes(blockedHost))).toEqual([patterns]);
			}

			const [[cursorQuery]] = await expectSearch(
				{ tag, untilId: similarNote.id },
				[localNote.id, oldLocal.id, oldRemote.id],
				['legacy'],
			);
			const [[multiTagQuery]] = await expectSearch(
				{ query: [[tag, extraTag]] },
				[similarNote.id, oldLocal.id],
				['legacy'],
			);
			for (const statement of [cursorQuery, multiTagQuery]) {
				expect(statement.match(/NOT ILIKE ALL\(ARRAY\[/gi)).toHaveLength(3);
			}

			// 「_」「%」はワイルドカード、「\_」は文字として扱う。notsample.invalid は残る。
			await notes.insert({ ...literalNote, visibility: 'public' });
			await expectSearch({ tag, limit: 1 }, [literalNote.id], ['recent']);
			meta.blockedHosts = ['s_mple.invalid', 'oth%.invalid', 'notsampl\\_.invalid'];
			const visible = [similarNote.id, localNote.id, oldLocal.id, oldRemote.id];
			await expectSearch({ tag, limit: 2 }, [similarNote.id, localNote.id], ['recent']);
			await expectSearch({ tag, limit: 4 }, visible, ['recent', 'fallback']);
			await expectSearch({ tag, limit: 4, untilId: recentId(8) }, visible, ['legacy']);
		} finally {
			meta.blockedHosts = previousHosts;
			await notes.delete([literalNote.id, ...fixtures.map(note => note.id)]);
			await users.delete(remoteUsers.map(user => user.id));
		}
	});

	describe('利用者数に応じた直近期間の拡張', () => {
		const activeTag = 'tag-active';
		const lessUsedTag = 'tag-less-used';
		const hiddenTag = 'tag-hidden';
		const tags = [activeTag, lessUsedTag];
		const remoteUserId = 'user-7';
		const remoteHost = 'remote.invalid';
		let recentIds: string[];
		let remoteNoteId: string;
		let extendedBoundaryId: string;
		let outsideId: string;
		let fixtureIds: string[] = [];

		beforeAll(async () => {
			const recentTime = boundaryTime + recentWindowSize * 1000;
			recentIds = [ids.gen(recentTime + 1000), ids.gen(recentTime)];
			remoteNoteId = ids.gen(boundaryTime - 13_000);
			const matchingNotes = [
				...recentIds.map(id => ({ id, tags })),
				{ id: ids.gen(recentTime + 2000), visibility: 'specified' as const, tags: [...tags, hiddenTag] },
				{ id: ids.gen(boundaryTime - 12_000), visibility: 'specified' as const, tags },
				{ id: remoteNoteId, userId: remoteUserId, userHost: remoteHost, tags },
			];
			// 既存の投稿も含め、extendedBoundaryId を新しい順でちょうど65,536件目にする。
			const fillerStart = boundaryTime - 14_000;
			const fillerCount = extendedWindowSize - baseNoteCount - matchingNotes.length - 1;
			const fillerIds = Array.from({ length: fillerCount }, (_, i) => ids.gen(fillerStart - i * 1000));
			extendedBoundaryId = ids.gen(fillerStart - fillerCount * 1000);
			outsideId = ids.gen(fillerStart - (fillerCount + 1) * 1000);
			matchingNotes.push({ id: extendedBoundaryId, tags: [...tags, hiddenTag] }, { id: outsideId, tags });
			fixtureIds = [...matchingNotes.map(note => note.id), ...fillerIds];

			await db.getRepository(MiUser).insert({ id: remoteUserId, username: remoteUserId, usernameLower: remoteUserId, host: remoteHost });
			await db.getRepository(MiHashtag).insert([
				{ id: activeTag, name: activeTag, mentionedUsersCount: 500 },
				{ id: lessUsedTag, name: lessUsedTag, mentionedUsersCount: 499, attachedUsersCount: 500 },
				{ id: hiddenTag, name: hiddenTag, mentionedUsersCount: 500 },
			]);
			await insertFillerNotes(fillerIds);
			await db.getRepository(MiNote).insert(matchingNotes.map(note => ({ userId, visibility: 'public' as const, text: 'test note', ...note })));
		});

		afterAll(async () => {
			if (fixtureIds.length === 0) return;
			await db.query('DELETE FROM "note" WHERE "id" = ANY($1::varchar[])', [fixtureIds]);
			await db.getRepository(MiHashtag).delete([activeTag, lessUsedTag, hiddenTag]);
			await db.getRepository(MiUser).delete(remoteUserId);
		});

		test.each([false, true])('GIN索引の有無で65,536件目の取得と範囲外からの再取得が変わらない (索引あり: %s)', async withIndex => {
			if (withIndex) await db.query('CREATE INDEX "notes_search_by_tag_test_gin" ON "note" USING gin ("tags")');
			try {
				const params = { tag: 'ＴＡＧ－ＡＣＴＩＶＥ', local: true };
				const extendedIds = [...recentIds, extendedBoundaryId];
				await expectSearch({ ...params, limit: 3 }, extendedIds, ['recent', 'extended']);
				await expectSearch({ ...params, limit: 4 }, [...extendedIds, outsideId], ['recent', 'extended', 'fallback']);
			} finally {
				if (withIndex) await db.query('DROP INDEX "notes_search_by_tag_test_gin"');
			}
		});

		test.each(['mute', 'block'])('拡張範囲でもミュート・被ブロックを反映する (%s)', async relation => {
			const users = db.getRepository(MiUser);
			const id = `viewer-${relation}`;
			const viewer = await users.save({ id, username: id, usernameLower: id, host: null, uri: null });
			try {
				const params = { tag: activeTag, limit: 3 };
				await expectSearch(params, [...recentIds, remoteNoteId], ['recent', 'extended']);
				if (relation === 'mute') {
					await db.getRepository(MiMuting).insert({ id: 'mute-1', muterId: id, muteeId: remoteUserId });
				} else {
					await db.getRepository(MiBlocking).insert({ id: 'block-1', blockerId: remoteUserId, blockeeId: id });
				}
				await expectSearch(params, [...recentIds, extendedBoundaryId], ['recent', 'extended'], viewer);
			} finally {
				await users.delete(id);
			}
		});

		test.each([7, 8])('limit=%i の4分の1以上に当たる2件が表示可能なら候補を広げる', async limit => {
			await expectSearch(
				{ tag: activeTag, local: true, limit },
				[...recentIds, extendedBoundaryId, outsideId],
				['recent', 'extended', 'fallback'],
			);
		});

		test.each([
			{ tag: activeTag, limit: 9, reason: '表示可能な2件が指定数の4分の1未満' },
			{ tag: lessUsedTag, limit: 8, reason: '利用者数が499人' },
		])('$reason なら直近の次に全期間を検索する', async ({ tag, limit }) => {
			await expectSearch({ tag, local: true, limit }, [...recentIds, extendedBoundaryId, outsideId], ['recent', 'fallback']);
		});

		test('利用者数が500人でも直近が表示可能な0件または満数なら候補を広げない', async () => {
			await expectSearch({ tag: hiddenTag, limit: 1 }, [extendedBoundaryId], ['recent', 'fallback']);
			await expectSearch({ tag: activeTag, local: true, limit: 2 }, recentIds, ['recent']);
		});

		test('利用者数が500人でもカーソルと query 配列は従来どおり1回検索する', async () => {
			await expectSearch({ tag: activeTag, local: true, untilId: recentIds[1], limit: 2 }, [extendedBoundaryId, outsideId], ['legacy']);
			await expectSearch({ query: [[activeTag, lessUsedTag]], local: true, limit: 3 }, [...recentIds, extendedBoundaryId], ['legacy']);
		});
	});
});
