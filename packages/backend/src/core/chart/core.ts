/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * チャートエンジン
 *
 * Tests located in test/chart
 */

import * as nestedProperty from 'nested-property';
import { EntitySchema, LessThan, Between } from 'typeorm';
import { dateUTC, isTimeSame, isTimeBefore, subtractTime, addTime } from '@/misc/prelude/time.js';
import type Logger from '@/logger.js';
import { bindThis } from '@/decorators.js';
import { MiRepository, miRepository } from '@/models/_.js';
import type { DataSource, EntitySchemaColumnOptions, Repository } from 'typeorm';

const COLUMN_PREFIX = '___' as const;
const UNIQUE_TEMP_COLUMN_PREFIX = 'unique_temp___' as const;
const COLUMN_DELIMITER = '_' as const;
const MAX_FLUSH_RETRIES = 3;

type Schema = Record<string, {
	uniqueIncrement?: boolean;

	intersection?: string[] | ReadonlyArray<string>;

	range?: 'big' | 'small' | 'medium';

	// previousな値を引き継ぐかどうか
	accumulate?: boolean;
}>;

type KeyToColumnName<T extends string> = T extends `${infer R1}.${infer R2}` ? `${R1}${typeof COLUMN_DELIMITER}${KeyToColumnName<R2>}` : T;

type Columns<S extends Schema> = {
	[K in keyof S as `${typeof COLUMN_PREFIX}${KeyToColumnName<string & K>}`]: number;
};

type TempColumnsForUnique<S extends Schema> = {
	[K in keyof S as `${typeof UNIQUE_TEMP_COLUMN_PREFIX}${KeyToColumnName<string & K>}`]: S[K]['uniqueIncrement'] extends true ? string[] : never;
};

type RawRecord<S extends Schema> = {
	id: number;

	/**
	 * 集計のグループ
	 */
	group?: string | null;

	/**
	 * 集計日時のUnixタイムスタンプ(秒)
	 */
	date: number;
} & TempColumnsForUnique<S> & Columns<S>;

const camelToSnake = (str: string): string => {
	return str.replace(/([A-Z])/g, s => '_' + s.charAt(0).toLowerCase());
};

type Commit<S extends Schema> = {
	[K in keyof S]?: S[K]['uniqueIncrement'] extends true ? string[] : number;
};

type Deltas = Map<string, number | Set<string>>;
type ChartDate = [number, number, number, number, number, number, number];
type GroupBuffer = {
	deltas: Deltas;
	failures: number;
};

export type KVs<S extends Schema> = {
	[K in keyof S]: number;
};

type ChartResult<T extends Schema> = {
	[P in keyof T]: number[];
};

type UnionToIntersection<T> = (T extends unknown ? (x: T) => void : never) extends (x: infer R) => void ? R : never;

type UnflattenSingleton<K extends string, V> = K extends `${infer A}.${infer B}`
	? { [_ in A]: UnflattenSingleton<B, V>; }
	: { [_ in K]: V; };

type Unflatten<T> = UnionToIntersection<
	{
		[K in Extract<keyof T, string>]: UnflattenSingleton<K, T[K]>;
	}[Extract<keyof T, string>]
>;

type ToJsonSchema<S> = {
	type: 'object';
	properties: {
		[K in keyof S]: S[K] extends number[] ? { type: 'array'; items: { type: 'number'; }; } : ToJsonSchema<S[K]>;
	},
	required: (keyof S)[];
};

type JsonSchemaObject = {
	type: 'object';
	properties: Record<string, JsonSchemaObject | { type: 'array'; items: { type: 'number'; }; } | undefined>;
	required: string[];
};

export function getJsonSchema<S extends Schema>(schema: S): ToJsonSchema<Unflatten<ChartResult<S>>> {
	const unflatten = (str: string, parent: JsonSchemaObject) => {
		const keys = str.split('.');
		const key = keys.shift();
		const nextKey = keys[0];

		if (key == null) return;

		const child = (parent.properties[key] ??= nextKey ? {
			type: 'object',
			properties: {},
			required: [],
		} : {
			type: 'array',
			items: {
				type: 'number',
			},
		});

		if (nextKey && child.type === 'object') unflatten(keys.join('.'), child);
	};

	const jsonSchema: JsonSchemaObject = {
		type: 'object',
		properties: {},
		required: [],
	};

	for (const k in schema) {
		unflatten(k, jsonSchema);
	}

	return jsonSchema as ToJsonSchema<Unflatten<ChartResult<S>>>;
}

/**
 * 様々なチャートの管理を司るクラス
 */
// eslint-disable-next-line import/no-default-export
export default abstract class Chart<T extends Schema> {
	private logger: Logger;

	public schema: T;

	private name: string;
	private pending = new Map<string | null, GroupBuffer>();
	private saving?: Promise<void>;
	private dataSource: DataSource;
	private hasUniqueMetrics: boolean;
	// ↓にしたいけどfindOneとかで型エラーになる
	//private repositoryForHour: Repository<RawRecord<T>> & MiRepository<RawRecord<T>>;
	//private repositoryForDay: Repository<RawRecord<T>> & MiRepository<RawRecord<T>>;
	protected repositoryForHour: Repository<{ id: number; group?: string | null; date: number; }> & MiRepository<{ id: number; group?: string | null; date: number; }>;
	protected repositoryForDay: Repository<{ id: number; group?: string | null; date: number; }> & MiRepository<{ id: number; group?: string | null; date: number; }>;
	/**
	 * 1日に一回程度実行されれば良いような計算処理を入れる(主にCASCADE削除などアプリケーション側で感知できない変動によるズレの修正用)
	 */
	protected abstract tickMajor(group: string | null): Promise<Partial<KVs<T>>>;

	/**
	 * 少なくとも最小スパン内に1回は実行されて欲しい計算処理を入れる
	 */
	protected abstract tickMinor(group: string | null): Promise<Partial<KVs<T>>>;

	private static convertSchemaToColumnDefinitions(schema: Schema): Record<string, EntitySchemaColumnOptions> {
		const columns: Record<string, EntitySchemaColumnOptions> = {};
		for (const [k, v] of Object.entries(schema)) {
			const name = k.replaceAll('.', COLUMN_DELIMITER);
			const type = v.range === 'big' ? 'bigint' : v.range === 'small' ? 'smallint' : 'integer';
			if (v.uniqueIncrement) {
				columns[UNIQUE_TEMP_COLUMN_PREFIX + name] = {
					type: 'varchar',
					array: true,
					default: '{}',
				};
				columns[COLUMN_PREFIX + name] = {
					type,
					default: 0,
				};
			} else {
				columns[COLUMN_PREFIX + name] = {
					type,
					default: 0,
				};
			}
		}
		return columns;
	}

	protected static dateToTimestamp(x: Date): number {
		return Math.floor(x.getTime() / 1000);
	}

	protected static parseDate(date: Date): ChartDate {
		const y = date.getUTCFullYear();
		const m = date.getUTCMonth();
		const d = date.getUTCDate();
		const h = date.getUTCHours();
		const _m = date.getUTCMinutes();
		const _s = date.getUTCSeconds();
		const _ms = date.getUTCMilliseconds();

		return [y, m, d, h, _m, _s, _ms];
	}

	protected static getCurrentDate() {
		return Chart.parseDate(new Date());
	}

	public static schemaToEntity(name: string, schema: Schema, grouped = false): {
		hour: EntitySchema,
		day: EntitySchema,
	} {
		const createEntity = (span: 'hour' | 'day'): EntitySchema => new EntitySchema({
			name: span === 'hour' ? `ChartX${name}` : `ChartDayX${name}`,
			tableName: span === 'hour' ? `__chart__${camelToSnake(name)}` : `__chart_day__${camelToSnake(name)}`,
			columns: {
				id: {
					type: 'integer',
					primary: true,
					generated: true,
				},
				date: {
					type: 'integer',
				},
				...(grouped ? {
					group: {
						type: 'varchar',
						length: 128,
					},
				} : {}),
				...Chart.convertSchemaToColumnDefinitions(schema),
			},
			indices: [{
				columns: grouped ? ['date', 'group'] : ['date'],
				unique: true,
			}],
			uniques: [{
				columns: grouped ? ['date', 'group'] : ['date'],
			}],
			relations: {
				/* TODO
					group: {
						target: () => Foo,
						type: 'many-to-one',
						onDelete: 'CASCADE',
					},
				*/
			},
		});

		return {
			hour: createEntity('hour'),
			day: createEntity('day'),
		};
	}

	private lock: (key: string) => Promise<() => void>;

	constructor(
		db: DataSource,
		lock: (key: string) => Promise<() => void>,
		logger: Logger,
		name: string,
		schema: T,
		grouped = false,
	) {
		this.dataSource = db;
		this.hasUniqueMetrics = Object.values(schema).some(metric => metric.uniqueIncrement);
		this.name = name;
		this.schema = schema;
		this.lock = lock;
		this.logger = logger;

		const { hour, day } = Chart.schemaToEntity(name, schema, grouped);
		this.repositoryForHour = db.getRepository<{ id: number; group?: string | null; date: number; }>(hour).extend(miRepository as MiRepository<{ id: number; group?: string | null; date: number; }>);
		this.repositoryForDay = db.getRepository<{ id: number; group?: string | null; date: number; }>(day).extend(miRepository as MiRepository<{ id: number; group?: string | null; date: number; }>);
	}

	@bindThis
	private convertRawRecord(x: RawRecord<T>): KVs<T> {
		const kvs = {} as Record<string, number>;
		for (const k of Object.keys(x).filter((k) => k.startsWith(COLUMN_PREFIX)) as (keyof Columns<T>)[]) {
			kvs[(k as string).substring(COLUMN_PREFIX.length).split(COLUMN_DELIMITER).join('.')] = x[k] as unknown as number;
		}
		return kvs as KVs<T>;
	}

	@bindThis
	private getNewLog(latest: KVs<T> | null): KVs<T> {
		const log = {} as Record<keyof T, number>;
		for (const [k, v] of Object.entries(this.schema) as ([keyof typeof this['schema'], this['schema'][string]])[]) {
			if (v.accumulate && latest) {
				log[k] = latest[k];
			} else {
				log[k] = 0;
			}
		}
		return log as KVs<T>;
	}

	/**
	 * 現在(=今のHour or Day)のログをデータベースから探して、あればそれを返し、なければ作成して返します。
	 */
	@bindThis
	private async claimCurrentLog(group: string | null, span: 'hour' | 'day', [y, m, d, h] = Chart.getCurrentDate(), manager = this.dataSource.manager): Promise<number> {
		const current = dateUTC(span === 'hour' ? [y, m, d, h] : [y, m, d]);

		const repository = manager.withRepository(span === 'hour' ? this.repositoryForHour : this.repositoryForDay);

		const date = Chart.dateToTimestamp(current);
		const where = { date, ...(group != null ? { group } : {}) };
		const currentLog = await repository.findOne({ where, select: { id: true } });
		if (currentLog != null) return currentLog.id;

		const lockKey = group != null ? `${this.name}:${date}:${span}:${group}` : `${this.name}:${date}:${span}`;
		const unlock = await this.lock(lockKey);
		try {
			// ロック内でもう1回チェックする
			const currentLog = await repository.findOne({ where, select: { id: true } });
			if (currentLog != null) return currentLog.id;

			const previous = await repository.findOne({
				where: { ...where, date: LessThan(date) },
				order: { date: -1 },
			}) as RawRecord<T> | null;
			const data = this.getNewLog(previous ? this.convertRawRecord(previous) : null);

			const columns = {} as Record<string, number | unknown[]>;
			for (const [k, v] of Object.entries(data)) {
				const name = k.replaceAll('.', COLUMN_DELIMITER);
				columns[COLUMN_PREFIX + name] = v;
			}

			// 新規ログ挿入
			const log = await repository.insertOne({
				...where,
				...columns,
			});

			this.logger.info(`${this.name + (group ? `:${group}` : '')}(${span}): New commit created`);

			return log.id;
		} finally {
			unlock();
		}
	}

	private mergeDelta(deltas: Deltas, key: string, value: number | string[] | Set<string>): void {
		const pending = deltas.get(key);
		if (typeof value === 'number') {
			deltas.set(key, ((pending as number | undefined) ?? 0) + value);
		} else if (pending instanceof Set) {
			for (const item of value) pending.add(item);
		} else {
			deltas.set(key, value instanceof Set ? value : new Set(value));
		}
	}

	protected commit(diff: Commit<T>, group: string | null = null): void {
		let buffer = this.pending.get(group);
		if (buffer == null) {
			buffer = { deltas: new Map(), failures: 0 };
			this.pending.set(group, buffer);
		}

		for (const [key, value] of Object.entries(diff)) {
			if (value == null || value === 0 || (Array.isArray(value) && value.length === 0)) continue;
			this.mergeDelta(buffer.deltas, key, value);
		}
	}

	@bindThis
	public async save(): Promise<void> {
		const flush = () => this.flush();
		const saving = this.saving ? this.saving.then(flush, flush) : flush();
		this.saving = saving;
		try {
			await saving;
		} finally {
			if (this.saving === saving) this.saving = undefined;
		}
	}

	private async flush(): Promise<void> {
		if (this.pending.size === 0) return;

		const batch = this.pending;
		this.pending = new Map();
		const date = Chart.getCurrentDate();
		const entries = batch.entries();

		// Share the iterator to bound database concurrency without queuing a job per group.
		await Promise.all(Array.from({ length: Math.min(batch.size, 4) }, async () => {
			for (const [group, buffer] of entries) {
				batch.delete(group);
				const label = this.name + (group ? `:${group}` : '');
				try {
					await this.flushGroup(date, group, buffer.deltas);
				} catch (error) {
					if (++buffer.failures >= MAX_FLUSH_RETRIES) {
						this.logger.error(`${label}: Dropped chart deltas after ${buffer.failures} failed flushes: ${String(error)}`);
					} else {
						const fresh = this.pending.get(group);
						if (fresh) {
							for (const [key, delta] of fresh.deltas) this.mergeDelta(buffer.deltas, key, delta);
						}
						this.pending.set(group, buffer);
					}
					continue;
				}
				this.logger.info(`${label}: Updated`);
			}
		}));
	}

	private async flushGroup(date: ChartDate, group: string | null, deltas: Deltas): Promise<void> {
		const runner = this.dataSource.createQueryRunner('master');
		try {
			const hour = await this.claimCurrentLog(group, 'hour', date, runner.manager);
			const day = await this.claimCurrentLog(group, 'day', date, runner.manager);

			await runner.manager.transaction(async manager => {
				await this.applyDeltas(manager.withRepository(this.repositoryForHour), hour, deltas);
				await this.applyDeltas(manager.withRepository(this.repositoryForDay), day, deltas);
			});
		} finally {
			// A release failure must not replay an already committed transaction.
			await runner.release().catch(error => {
				this.logger.error(error instanceof Error ? error : String(error));
			});
		}
	}

	private async applyDeltas(
		repository: Chart<T>['repositoryForHour'],
		id: number,
		deltas: Deltas,
	): Promise<void> {
		// Lock before reading stored sets so concurrent processes see the latest membership.
		const log = this.hasUniqueMetrics ? await repository.findOneOrFail({
			where: { id },
			lock: { mode: 'pessimistic_write' },
		}) as RawRecord<T> : null;

		const columns: Record<string, number | string[] | (() => string)> = {};
		const uniqueValues = new Map<string, Set<string>>();
		const getUniqueValues = (key: string): Set<string> => {
			let values = uniqueValues.get(key);
			if (values == null) {
				const column = UNIQUE_TEMP_COLUMN_PREFIX + key.replaceAll('.', COLUMN_DELIMITER) as keyof TempColumnsForUnique<T>;
				values = new Set(log?.[column] as string[] | undefined);
				uniqueValues.set(key, values);
			}
			return values;
		};

		for (const [key, delta] of deltas) {
			const suffix = key.replaceAll('.', COLUMN_DELIMITER);
			const column = COLUMN_PREFIX + suffix;
			if (typeof delta === 'number') {
				if (delta > 0) columns[column] = () => `"${column}" + ${delta}`;
				if (delta < 0) columns[column] = () => `"${column}" - ${Math.abs(delta)}`;
			} else {
				const values = getUniqueValues(key);
				const previousSize = values.size;
				for (const item of delta) values.add(item);
				if (values.size !== previousSize) columns[UNIQUE_TEMP_COLUMN_PREFIX + suffix] = [...values];
				columns[column] = values.size;
			}
		}

		for (const [key, { intersection }] of Object.entries(this.schema)) {
			if (!intersection) continue;

			let values = getUniqueValues(intersection[0]);
			for (const key of intersection.slice(1)) {
				values = values.intersection(getUniqueValues(key));
			}
			columns[COLUMN_PREFIX + key.replaceAll('.', COLUMN_DELIMITER)] = values.size;
		}

		if (Object.keys(columns).length > 0) {
			await repository.createQueryBuilder()
				.update()
				.set(columns)
				.where('id = :id', { id })
				.execute();
		}
	}

	@bindThis
	public async tick(major: boolean, group: string | null = null): Promise<void> {
		const data = major ? await this.tickMajor(group) : await this.tickMinor(group);

		const columns = {} as Record<keyof Columns<T>, number>;
		for (const [k, v] of Object.entries(data) as ([keyof typeof data, number])[]) {
			const name = COLUMN_PREFIX + (k as string).replaceAll('.', COLUMN_DELIMITER) as keyof Columns<T>;
			columns[name] = v;
		}

		if (Object.keys(columns).length === 0) {
			return;
		}

		const update = async (hourId: number, dayId: number): Promise<void> => {
			await Promise.all([
				this.repositoryForHour.createQueryBuilder()
					.update()
					.set(columns)
					.where('id = :id', { id: hourId })
					.execute(),
				this.repositoryForDay.createQueryBuilder()
					.update()
					.set(columns)
					.where('id = :id', { id: dayId })
					.execute(),
			]);
		};

		return Promise.all([
			this.claimCurrentLog(group, 'hour'),
			this.claimCurrentLog(group, 'day'),
		]).then(([hourId, dayId]) =>
			update(hourId, dayId));
	}

	@bindThis
	public resync(group: string | null = null): Promise<void> {
		return this.tick(true, group);
	}

	@bindThis
	public async clean(): Promise<void> {
		const current = dateUTC(Chart.getCurrentDate());

		// 一日以上前かつ三日以内
		const gt = Chart.dateToTimestamp(current) - (60 * 60 * 24 * 3);
		const lt = Chart.dateToTimestamp(current) - (60 * 60 * 24);

		const columns = {} as Record<keyof TempColumnsForUnique<T>, []>;
		for (const [k, v] of Object.entries(this.schema)) {
			if (v.uniqueIncrement) {
				const name = UNIQUE_TEMP_COLUMN_PREFIX + k.replaceAll('.', COLUMN_DELIMITER) as keyof TempColumnsForUnique<T>;
				columns[name] = [];
			}
		}

		if (Object.keys(columns).length === 0) {
			return;
		}

		await Promise.all([
			this.repositoryForHour.createQueryBuilder()
				.update()
				.set(columns)
				.where('date > :gt', { gt })
				.andWhere('date < :lt', { lt })
				.execute(),
			this.repositoryForDay.createQueryBuilder()
				.update()
				.set(columns)
				.where('date > :gt', { gt })
				.andWhere('date < :lt', { lt })
				.execute(),
		]);
	}

	@bindThis
	public async getChartRaw(span: 'hour' | 'day', amount: number, cursor: Date | null, group: string | null = null): Promise<ChartResult<T>> {
		const [y, m, d, h, _m, _s, _ms] = cursor ? Chart.parseDate(subtractTime(addTime(cursor, 1, span), 1)) : Chart.getCurrentDate();
		const [y2, m2, d2, h2] = cursor ? Chart.parseDate(addTime(cursor, 1, span)) : [] as never;

		const lt = dateUTC([y, m, d, h, _m, _s, _ms]);

		const gt = span === 'day'
			? subtractTime(cursor ? dateUTC([y2, m2, d2, 0]) : dateUTC([y, m, d, 0]), amount - 1, 'day')
			: subtractTime(cursor ? dateUTC([y2, m2, d2, h2]) : dateUTC([y, m, d, h]), amount - 1, 'hour');

		const repository = span === 'hour' ? this.repositoryForHour : this.repositoryForDay;

		// ログ取得
		let logs = await repository.find({
			where: {
				date: Between(Chart.dateToTimestamp(gt), Chart.dateToTimestamp(lt)),
				...(group ? { group: group } : {}),
			},
			order: {
				date: -1,
			},
		}) as RawRecord<T>[];

		// 要求された範囲にログがひとつもなかったら
		if (logs.length === 0) {
			// もっとも新しいログを持ってくる
			// (すくなくともひとつログが無いと補間できないため)
			const recentLog = await repository.findOne({
				where: group ? {
					group: group,
				} : {},
				order: {
					date: -1,
				},
			}) as RawRecord<T> | undefined;

			if (recentLog) {
				logs = [recentLog];
			}

		// 要求された範囲の最も古い箇所に位置するログが存在しなかったら
		} else if (!isTimeSame(new Date(logs[logs.length - 1].date * 1000), gt)) {
			// 要求された範囲の最も古い箇所時点での最も新しいログを持ってきて末尾に追加する
			// (補間できないため)
			const outdatedLog = await repository.findOne({
				where: {
					date: LessThan(Chart.dateToTimestamp(gt)),
					...(group ? { group: group } : {}),
				},
				order: {
					date: -1,
				},
			}) as RawRecord<T> | undefined;

			if (outdatedLog) {
				logs.push(outdatedLog);
			}
		}

		const chart: KVs<T>[] = [];

		for (let i = (amount - 1); i >= 0; i--) {
			const current = subtractTime(dateUTC(span === 'hour' ? [y, m, d, h] : [y, m, d]), i, span);

			const log = logs.find(l => isTimeSame(new Date(l.date * 1000), current));

			if (log) {
				chart.unshift(this.convertRawRecord(log));
			} else {
				// 補間
				const latest = logs.find(l => isTimeBefore(new Date(l.date * 1000), current));
				const data = latest ? this.convertRawRecord(latest) : null;
				chart.unshift(this.getNewLog(data));
			}
		}

		const res: Partial<ChartResult<T>> = {};

		/**
		 * [{ foo: 1, bar: 5 }, { foo: 2, bar: 6 }, { foo: 3, bar: 7 }]
		 * を
		 * { foo: [1, 2, 3], bar: [5, 6, 7] }
		 * にする
		 */
		for (const record of chart) {
			for (const [k, v] of Object.entries(record) as ([keyof typeof record, number])[]) {
				(res[k] ??= []).push(v);
			}
		}

		return res as ChartResult<T>;
	}

	@bindThis
	public async getChart(span: 'hour' | 'day', amount: number, cursor: Date | null, group: string | null = null): Promise<Unflatten<ChartResult<T>>> {
		const result = await this.getChartRaw(span, amount, cursor, group);
		const object = {};
		for (const [k, v] of Object.entries(result)) {
			nestedProperty.set(object, k, v);
		}
		return object as Unflatten<ChartResult<T>>;
	}
}
