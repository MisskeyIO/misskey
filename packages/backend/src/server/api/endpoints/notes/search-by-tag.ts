/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Brackets } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import type { NotesRepository } from '@/models/_.js';
import { safeForSql } from '@/misc/safe-for-sql.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { unique } from '@/misc/prelude/array.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { QueryService } from '@/core/QueryService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['notes', 'hashtags'],

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Note',
		},
	},
} as const;

export const paramDef = {
	allOf: [
		{
			anyOf: [
				{
					type: 'object',
					properties: {
						tag: { type: 'string', minLength: 1 },
					},
					required: ['tag'],
				},
				{
					type: 'object',
					properties: {
						query: {
							type: 'array',
							description: 'The outer arrays are chained with OR, the inner arrays are chained with AND.',
							items: {
								type: 'array',
								items: {
									type: 'string',
									minLength: 1,
								},
								minItems: 1,
							},
							minItems: 1,
						},
					},
					required: ['query'],
				},
			],
		},
		{
			type: 'object',
			properties: {
				local: { type: 'boolean', nullable: true, default: null },
				reply: { type: 'boolean', nullable: true, default: null },
				renote: { type: 'boolean', nullable: true, default: null },
				withFiles: {
					type: 'boolean',
					default: false,
					description: 'Only show notes that have attached files.',
				},
				poll: { type: 'boolean', nullable: true, default: null },
				sinceId: { type: 'string', format: 'misskey:id' },
				untilId: { type: 'string', format: 'misskey:id' },
				sinceDate: { type: 'integer' },
				untilDate: { type: 'integer' },
				limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
			},
		},
	],
} as const;

function normalizeAndValidateTag(tag: string): string {
	const normalized = normalizeForSearch(tag);
	if (!safeForSql(normalized)) throw new Error('Injection');
	return normalized;
}

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private noteEntityService: NoteEntityService,
		private queryService: QueryService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const query = this.queryService.makePaginationQuery(this.notesRepository.createQueryBuilder('note'), ps.sinceId, ps.untilId, ps.sinceDate, ps.untilDate)
				.innerJoinAndSelect('note.user', 'user')
				.leftJoinAndSelect('note.reply', 'reply')
				.leftJoinAndSelect('note.renote', 'renote')
				.leftJoinAndSelect('reply.user', 'replyUser')
				.leftJoinAndSelect('renote.user', 'renoteUser');

			const isFirstTagPage = 'tag' in ps && !('query' in ps)
				&& ps.sinceId === undefined && ps.untilId === undefined
				&& ps.sinceDate === undefined && ps.untilDate === undefined;

			this.queryService.generateVisibilityQuery(query, me);
			this.queryService.generateBaseNoteFilteringQuery(query, me, { useBlockedHostSubquery: isFirstTagPage });

			try {
				if ('tag' in ps) {
					query.setParameter('tag', [normalizeAndValidateTag(ps.tag)]);
					if (!isFirstTagPage) query.andWhere(':tag <@ note.tags');
				} else {
					query.andWhere(new Brackets(qb => {
						for (const [i, tags] of ps.query.entries()) {
							const param = `tags${i}`;
							qb.orWhere(`:${param} <@ note.tags`, { [param]: unique(tags.map(normalizeAndValidateTag)) });
						}
					}));
				}
			} catch (e) {
				if (e === 'Injection') return [];
				throw e;
			}

			if (ps.local != null) {
				query.andWhere(ps.local ? 'user.host IS NULL' : 'user.host IS NOT NULL');
			}

			if (ps.reply != null) {
				if (ps.reply) {
					query.andWhere('note.replyId IS NOT NULL');
				} else {
					query.andWhere('note.replyId IS NULL');
				}
			}

			if (ps.renote != null) {
				if (ps.renote) {
					query.andWhere('note.renoteId IS NOT NULL');
				} else {
					query.andWhere('note.renoteId IS NULL');
				}
			}

			if (ps.withFiles) {
				query.andWhere('note.fileIds != \'{}\'');
			}

			if (ps.poll != null) {
				if (ps.poll) {
					query.andWhere('note.hasPoll = TRUE');
				} else {
					query.andWhere('note.hasPoll = FALSE');
				}
			}

			query.limit(ps.limit);
			let notes;
			if (isFirstTagPage) {
				// 候補ごとにIDを単要素配列で比較し、本文側の広い先行走査を避けて主キーで取得できるようにする。
				const noteIdMatch = 'note.id = ANY(ARRAY[tagged.id])';
				// 最新16,384件に絞ってから、タグや可視性などの条件を適用する。
				const recentCandidates = this.notesRepository.createQueryBuilder('candidate')
					.select('candidate.id', 'id')
					.addSelect('candidate.tags', 'tags')
					.orderBy('candidate.id', 'DESC')
					.limit(16384);
				notes = await query.clone()
					.innerJoin(`(${recentCandidates.getQuery()})`, 'tagged', `${noteIdMatch} AND :tag <@ tagged.tags`)
					.orderBy('tagged.id', 'DESC')
					.getMany();

				if (notes.length < ps.limit) {
					// GINで絞ったIDを先に並べ、可視性などの条件を適用してページ全体を取り直す。
					const taggedCandidates = this.notesRepository.createQueryBuilder('candidate')
						.select('candidate.id', 'id')
						.addSelect('CONCAT(candidate.id)', 'sort_key')
						.where(':tag <@ candidate.tags')
						.orderBy('sort_key', 'DESC');
					notes = await query
						.innerJoin(`(${taggedCandidates.getQuery()})`, 'tagged', noteIdMatch)
						.orderBy('tagged.sort_key', 'DESC')
						.getMany();
				}
			} else {
				notes = await query.getMany();
			}

			return await this.noteEntityService.packMany(notes, me);
		});
	}
}
