/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { paramDef } from '@/server/api/endpoints/notes/search-by-tag.js';
import type { Packed, SchemaType } from '@/misc/json-schema.js';
import type { TestingModule } from '@nestjs/testing';
import type { DataSource } from 'typeorm';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import { QueryService } from '@/core/QueryService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { MiNote } from '@/models/Note.js';
import { MiUser } from '@/models/User.js';
import SearchByTag from '@/server/api/endpoints/notes/search-by-tag.js';

describe('notes/search-by-tag のDB取得', () => {
	let app: TestingModule | undefined;
	let db: DataSource;
	let endpoint: SearchByTag;
	let noteEntityService: NoteEntityService;
	const recentWindowSize = 16_384;
	const boundaryTime = Date.UTC(2024, 0, 1);
	let oldIds: string[];
	let boundaryId: string;
	let recentSparseIds: string[];

	beforeAll(async () => {
		app = await Test.createTestingModule({ imports: [GlobalModule, CoreModule] }).compile();
		await app.init();
		db = app.get(DI.db);
		noteEntityService = app.get(NoteEntityService);
		endpoint = new SearchByTag(app.get(DI.notesRepository), noteEntityService, app.get(QueryService));
		const ids = app.get(IdService);
		oldIds = Array.from({ length: 11 }, (_, i) => ids.gen(boundaryTime - (11 - i) * 1000));
		boundaryId = ids.gen(boundaryTime);
		const latestId = ids.gen(boundaryTime + (recentWindowSize - 1) * 1000);
		const hiddenId = ids.gen(boundaryTime - 10_500);
		const fillerIds = Array.from({ length: recentWindowSize - 2 }, (_, i) => ids.gen(boundaryTime + (i + 1) * 1000));
		recentSparseIds = [latestId, ...fillerIds.splice(-8).reverse()];

		const userId = 'user-1';
		await db.getRepository(MiUser).insert({ id: userId, username: userId, usernameLower: userId });
		await db.query(`
			INSERT INTO "note" ("id", "userId", "visibility", "tags")
			SELECT id, $2, 'public', '{}' FROM unnest($1::varchar[]) AS ids(id)
		`, [fillerIds, userId]);
		await db.getRepository(MiNote).insert([
			...oldIds.map((id, i) => ({ id, tags: i === 0 ? ['tag-sparse', 'tag-rare', 'tag-with-hidden'] : ['tag-sparse'] })),
			{ id: hiddenId, visibility: 'specified' as const, tags: ['tag-with-hidden'] },
			{ id: boundaryId, tags: ['tag-dense'] },
			...recentSparseIds.slice(1).map(id => ({ id, tags: ['tag-sparse', 'tag-with-hidden'] })),
			{ id: latestId, tags: ['tag-dense', 'tag-sparse', 'tag-with-hidden'] },
		].map(note => ({ userId, visibility: 'public' as const, text: 'test note', ...note })));
	});

	afterAll(async () => {
		await app?.close();
	});

	async function expectSearch(
		params: Partial<SchemaType<typeof paramDef>>,
		expectedIds: string[],
		paths: ('recent' | 'fallback' | 'legacy')[],
	) {
		const sql = vi.spyOn(db.logger, 'logQuery');
		const packMany = vi.spyOn(noteEntityService, 'packMany');
		const notes: Packed<'Note'>[] = await endpoint.exec(params, null, null);
		expect(notes.map(note => note.id)).toEqual(expectedIds);
		expect(packMany).toHaveBeenCalledTimes(1);

		const reads = sql.mock.calls.filter(([statement]) => statement.includes('FROM "note" "note"'));
		expect(reads).toHaveLength(paths.length);
		for (const [index, path] of paths.entries()) {
			const [statement] = reads[index];
			expect(/\bORDER BY "?candidate"?\."?id"? DESC LIMIT 16384\s*\)/i.test(statement)).toBe(path === 'recent');
			expect(/\bORDER BY "?tagged"?\."?sort_key"? DESC\b/i.test(statement)).toBe(path === 'fallback');
			if (path === 'fallback') {
				expect(statement).toMatch(/\bWHERE\s+\(?\$\d+\s*<@\s*"?candidate"?\."?tags"?\)?\s+ORDER BY "?sort_key"? DESC\s*\)/i);
				expect(statement).toMatch(new RegExp(`ORDER BY "?tagged"?\\."?sort_key"? DESC LIMIT ${params.limit ?? 10}$`, 'i'));
			}
		}
	}

	test('最新16384件目を含めてページが埋まれば1回で取得する', async () => {
		await expectSearch({ tag: 'tag-dense', limit: 2 }, [recentSparseIds[0], boundaryId], ['recent']);
	});

	test('直近に9件あり、10件目が範囲の直後なら全期間から新着順で補う', async () => {
		await expectSearch({ tag: 'tag-sparse' }, [...recentSparseIds, oldIds[oldIds.length - 1]], ['recent', 'fallback']);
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
});
