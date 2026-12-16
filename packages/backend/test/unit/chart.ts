/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { describe, beforeEach, afterEach, test, vi } from 'vitest';
import * as lolex from '@sinonjs/fake-timers';
import { DataSource } from 'typeorm';
import * as Redis from 'ioredis';
import { mock } from 'vitest-mock-extended';
import { ChartManagementService } from '@/core/chart/ChartManagementService.js';
import FederationChart from '@/core/chart/charts/federation.js';
import { entity as FederationChartEntity } from '@/core/chart/charts/entities/federation.js';
import TestChart from '@/core/chart/charts/test.js';
import TestGroupedChart from '@/core/chart/charts/test-grouped.js';
import TestUniqueChart from '@/core/chart/charts/test-unique.js';
import TestIntersectionChart from '@/core/chart/charts/test-intersection.js';
import { entity as TestChartEntity } from '@/core/chart/charts/entities/test.js';
import { entity as TestGroupedChartEntity } from '@/core/chart/charts/entities/test-grouped.js';
import { entity as TestUniqueChartEntity } from '@/core/chart/charts/entities/test-unique.js';
import { entity as TestIntersectionChartEntity } from '@/core/chart/charts/entities/test-intersection.js';
import { loadConfig } from '@/config.js';
import Logger from '@/logger.js';
import type { ChartLoggerService } from '@/core/chart/ChartLoggerService.js';
import type { Mocked } from 'vitest';

describe('Chart', () => {
	const config = loadConfig();

	let db: DataSource;
	const redisForTimelines = {
		set: () => Promise.resolve('OK'),
		get: () => Promise.resolve(null),
	} as unknown as Mocked<Redis.Redis>;

	let logger: Logger;
	let testChart: TestChart;
	let testGroupedChart: TestGroupedChart;
	let testUniqueChart: TestUniqueChart;
	let testIntersectionChart: TestIntersectionChart;
	let clock: lolex.Clock;

	beforeEach(async () => {
		db = new DataSource({
			type: 'postgres',
			host: config.db.host,
			port: config.db.port,
			username: config.db.user,
			password: config.db.pass,
			database: config.db.db,
			extra: {
				statement_timeout: 1000 * 10,
				...config.db.extra,
			},
			synchronize: true,
			dropSchema: true,
			maxQueryExecutionTime: 300,
			entities: [
				FederationChartEntity.hour, FederationChartEntity.day,
				TestChartEntity.hour, TestChartEntity.day,
				TestGroupedChartEntity.hour, TestGroupedChartEntity.day,
				TestUniqueChartEntity.hour, TestUniqueChartEntity.day,
				TestIntersectionChartEntity.hour, TestIntersectionChartEntity.day,
			],
			migrations: ['../../migration/*.js'],
		});

		await db.initialize();
		clock = lolex.install({
			// https://github.com/sinonjs/sinon/issues/2620
			toFake: Object.keys(lolex.timers).filter((key) => !['nextTick', 'queueMicrotask'].includes(key)) as lolex.FakeMethod[],
			now: new Date(Date.UTC(2000, 0, 1, 0, 0, 0)),
			shouldClearNativeTimers: true,
		});

		logger = new Logger('chart'); // TODO: モックにする
		testChart = new TestChart(db, redisForTimelines, logger);
		testGroupedChart = new TestGroupedChart(db, redisForTimelines, logger);
		testUniqueChart = new TestUniqueChart(db, redisForTimelines, logger);
		testIntersectionChart = new TestIntersectionChart(db, redisForTimelines, logger);
	});

	afterEach(async () => {
		if (!db.isInitialized) return;
		clock.uninstall();
		await db.destroy();
	});

	test('Can updates', async () => {
		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});
	});

	test('Can updates (dec)', async () => {
		await testChart.decrement();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [1, 0, 0],
				inc: [0, 0, 0],
				total: [-1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [1, 0, 0],
				inc: [0, 0, 0],
				total: [-1, 0, 0],
			},
		});
	});

	test('Empty chart', async () => {
		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [0, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [0, 0, 0],
			},
		});
	});

	test('Can updates at multiple times at same time', async () => {
		await testChart.increment();
		await testChart.increment();
		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [3, 0, 0],
				total: [3, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [3, 0, 0],
				total: [3, 0, 0],
			},
		});
	});

	test('複数回saveされてもデータの更新は一度だけ', async () => {
		await testChart.increment();
		await testChart.save();
		await testChart.save();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});
	});

	test('Compacts additions, subtractions and signed totals before saving', async () => {
		for (let i = 0; i < 12_000; i++) {
			await testChart.increment();
			if (i % 2 === 0) await testChart.decrement();
		}

		assert.deepStrictEqual(testChart['pending'].get(null)?.deltas, new Map([
			['foo.total', 6_000],
			['foo.inc', 12_000],
			['foo.dec', 6_000],
		]));
		await testChart.save();

		for (const span of ['hour', 'day'] as const) {
			assert.deepStrictEqual(await testChart.getChart(span, 1, null), {
				foo: { total: [6_000], inc: [12_000], dec: [6_000] },
			});
		}
	});

	test('Serializes saves and separates events arriving during a flush', async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const applyDeltas = testChart['applyDeltas'].bind(testChart);
		let calls = 0;
		testChart['applyDeltas'] = async (...args) => {
			if (++calls === 2) {
				entered.resolve();
				await release.promise;
			}
			await applyDeltas(...args);
		};

		await testChart.increment();
		const first = testChart.save();
		await Promise.race([first, entered.promise]);

		clock.tick('01:00:00');
		await testChart.increment();
		await testChart.decrement();
		const second = testChart.save();
		clock.tick('01:00:00');
		await testChart.increment();
		const callsBeforeRelease = calls;
		release.resolve();
		await Promise.all([first, second]);

		assert.strictEqual(callsBeforeRelease, 2);
		assert.strictEqual(calls, 4);
		assert.deepStrictEqual(await testChart.getChart('hour', 3, null), {
			foo: { total: [2, 1, 1], inc: [2, 0, 1], dec: [1, 0, 0] },
		});
		assert.deepStrictEqual(await testChart.getChart('day', 1, null), {
			foo: { total: [2], inc: [3], dec: [1] },
		});
		assert.strictEqual(testChart['pending'].size, 0);
	});

	test('Rolls back the hour and retries failed deltas with concurrent writes after UTC midnight', async () => {
		clock.setSystemTime(new Date(Date.UTC(2000, 0, 1, 23)));
		await testChart.increment();
		await testChart.save();
		await db.query('ALTER TABLE "__chart_day__test" ADD CONSTRAINT reject_updates CHECK ("___foo_inc" <= 1)');

		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const applyDeltas = testChart['applyDeltas'].bind(testChart);
		testChart['applyDeltas'] = async (...args) => {
			if (args[0].metadata.tableName === '__chart_day__test') {
				entered.resolve();
				await release.promise;
			}
			await applyDeltas(...args);
		};

		await testChart.increment();
		const first = testChart.save();
		await Promise.race([first, entered.promise]);
		await testChart.increment();
		await testChart.increment();
		release.resolve();
		await first;

		for (const span of ['hour', 'day'] as const) {
			assert.deepStrictEqual(await testChart.getChart(span, 1, null), {
				foo: { total: [1], inc: [1], dec: [0] },
			});
		}

		await db.query('ALTER TABLE "__chart_day__test" DROP CONSTRAINT reject_updates');
		clock.setSystemTime(new Date(Date.UTC(2000, 0, 2)));
		await testChart.save();
		await testChart.save();

		for (const span of ['hour', 'day'] as const) {
			assert.deepStrictEqual(await testChart.getChart(span, 2, null), {
				foo: { total: [4, 1], inc: [3, 1], dec: [0, 0] },
			});
		}
	});

	test('Can updates at different times', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('01:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 1, 0],
				total: [2, 1, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	// 仕様上はこうなってほしいけど、実装は難しそうなのでskip
	/*
	test('Can updates at different times without save', async () => {
		await testChart.increment();

		clock.tick('01:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 1, 0],
				total: [2, 1, 0]
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0]
			},
		});
	});
	*/

	test('Can padding', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('02:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 1],
				total: [2, 1, 1],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	// 要求された範囲にログがひとつもない場合でもパディングできる
	test('Can padding from past range', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('05:00:00');

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [1, 1, 1],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});
	});

	// 要求された範囲の最も古い箇所に位置するログが存在しない場合でもパディングできる
	// Issue #3190
	test('Can padding from past range 2', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('05:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [2, 1, 1],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	test('Can specify offset', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('01:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));
		const chartDays = await testChart.getChart('day', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	test('Can specify offset (floor time)', async () => {
		clock.tick('00:30:00');

		await testChart.increment();
		await testChart.save();

		clock.tick('01:30:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));
		const chartDays = await testChart.getChart('day', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	describe('Grouped', () => {
		test('Flushes healthy groups while another group keeps failing', async () => {
			await db.query('ALTER TABLE "__chart_day__test_grouped" ADD CONSTRAINT reject_bob CHECK ("group" <> \'bob\' OR "___foo_inc" = 0)');
			for (let i = 0; i < 1_000; i++) {
				await testGroupedChart.increment('alice');
				await testGroupedChart.increment('bob');
				if (i % 2 === 0) await testGroupedChart.increment('carol');
			}
			assert.deepStrictEqual(Array.from(testGroupedChart['pending'], ([group, { deltas }]) => [group, deltas.get('foo.inc')]), [
				['alice', 1_000],
				['bob', 1_000],
				['carol', 500],
			]);
			await testGroupedChart.save();
			await testGroupedChart.increment('alice');
			await testGroupedChart.save();

			for (const span of ['hour', 'day'] as const) {
				for (const [group, count] of [['alice', 1_001], ['bob', 0], ['carol', 500]] as const) {
					assert.deepStrictEqual(await testGroupedChart.getChart(span, 1, null, group), {
						foo: { total: [count], inc: [count], dec: [0] },
					});
				}
			}
		});

		test('Drops a group after three failures and accepts fresh deltas', async () => {
			const chartLogger = mock<Logger>();
			const chart = new TestGroupedChart(db, redisForTimelines, chartLogger);
			await db.query('ALTER TABLE "__chart_day__test_grouped" ADD CONSTRAINT reject_updates CHECK ("___foo_inc" = 0)');
			await chart.increment('bob');

			for (const failures of [1, 2]) {
				await chart.save();
				assert.strictEqual(chart['pending'].size, 1);
				assert.strictEqual(chart['pending'].get('bob')?.failures, failures);
				assert.strictEqual(chart['pending'].get('bob')?.deltas.get('foo.inc'), 1);
				clock.tick('01:00:00');
			}

			await chart.save();
			assert.strictEqual(chart['pending'].size, 0);
			assert.strictEqual(chartLogger.error.mock.calls.length, 1);
			assert.match(String(chartLogger.error.mock.calls[0][0]), /bob.*3 failed flushes.*reject_updates/);

			await db.query('ALTER TABLE "__chart_day__test_grouped" DROP CONSTRAINT reject_updates');
			await chart.save();
			await chart.increment('bob');
			await chart.save();
			for (const span of ['hour', 'day'] as const) {
				assert.deepStrictEqual(await chart.getChart(span, 1, null, 'bob'), {
					foo: { total: [1], inc: [1], dec: [0] },
				});
			}
		});

		test('Can updates', async () => {
			await testGroupedChart.increment('alice');
			await testGroupedChart.save();

			const aliceChartHours = await testGroupedChart.getChart('hour', 3, null, 'alice');
			const aliceChartDays = await testGroupedChart.getChart('day', 3, null, 'alice');
			const bobChartHours = await testGroupedChart.getChart('hour', 3, null, 'bob');
			const bobChartDays = await testGroupedChart.getChart('day', 3, null, 'bob');

			assert.deepStrictEqual(aliceChartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [1, 0, 0],
				},
			});

			assert.deepStrictEqual(aliceChartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [1, 0, 0],
				},
			});

			assert.deepStrictEqual(bobChartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [0, 0, 0],
				},
			});

			assert.deepStrictEqual(bobChartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [0, 0, 0],
				},
			});
		});
	});

	describe('Unique increment', () => {
		test('Merges existing and concurrent unique values, including punctuation', async () => {
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.save();

			const otherChart = new TestUniqueChart(db, redisForTimelines, logger);
			const key = 'single\' double" comma, backslash\\';
			await testUniqueChart.uniqueIncrement(key);
			await testUniqueChart.uniqueIncrement('alice');
			await otherChart.uniqueIncrement('bob');
			await otherChart.uniqueIncrement(key);
			await Promise.all([testUniqueChart.save(), otherChart.save()]);

			for (const [span, entity] of [['hour', TestUniqueChartEntity.hour], ['day', TestUniqueChartEntity.day]] as const) {
				assert.deepStrictEqual(await testUniqueChart.getChart(span, 1, null), { foo: [3] });
				const [row] = await db.getRepository(entity).find();
				assert.deepStrictEqual(new Set(row.unique_temp___foo), new Set(['alice', 'bob', key]));
				assert.strictEqual(row.unique_temp___foo.length, 3);
			}
		});

		test('Merges unique deltas into the current bucket after historical cleanup', async () => {
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.save();
			await db.query('ALTER TABLE "__chart_day__test_unique" ADD CONSTRAINT reject_updates CHECK ("___foo" <= 1)');
			await testUniqueChart.uniqueIncrement('bob');
			await testUniqueChart.uniqueIncrement('dave');
			await testUniqueChart.save();

			clock.setSystemTime(new Date(Date.UTC(2000, 0, 3)));
			await testUniqueChart.clean();
			await db.query('ALTER TABLE "__chart_day__test_unique" DROP CONSTRAINT reject_updates');
			await testUniqueChart.uniqueIncrement('dave');
			await testUniqueChart.uniqueIncrement('carol');
			await testUniqueChart.save();

			const original = Math.floor(Date.UTC(2000, 0, 1) / 1000);
			for (const [span, entity] of [['hour', TestUniqueChartEntity.hour], ['day', TestUniqueChartEntity.day]] as const) {
				assert.deepStrictEqual(await testUniqueChart.getChart(span, 1, null), { foo: [3] });
				const historical = await db.getRepository(entity).findOneByOrFail({ date: original });
				assert.strictEqual(historical.___foo, 1);
				assert.deepStrictEqual(historical.unique_temp___foo, []);
			}
		});

		test('Can updates', async () => {
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.uniqueIncrement('bob');
			await testUniqueChart.save();

			const chartHours = await testUniqueChart.getChart('hour', 3, null);
			const chartDays = await testUniqueChart.getChart('day', 3, null);

			assert.deepStrictEqual(chartHours, {
				foo: [2, 0, 0],
			});

			assert.deepStrictEqual(chartDays, {
				foo: [2, 0, 0],
			});
		});

		describe('Intersection', () => {
			test('Intersects persisted and pending values in each span', async () => {
				await testIntersectionChart.addA('alice');
				await testIntersectionChart.save();

				clock.tick('01:00:00');
				await testIntersectionChart.addB('alice');
				await testIntersectionChart.addA('bob');
				await testIntersectionChart.addB('bob');
				await testIntersectionChart.save();

				assert.deepStrictEqual(await testIntersectionChart.getChart('hour', 1, null), {
					a: [1], b: [2], aAndB: [1],
				});
				assert.deepStrictEqual(await testIntersectionChart.getChart('day', 1, null), {
					a: [2], b: [2], aAndB: [2],
				});
			});

			test('条件が満たされていない場合はカウントされない', async () => {
				await testIntersectionChart.addA('alice');
				await testIntersectionChart.addA('bob');
				await testIntersectionChart.addB('carol');
				await testIntersectionChart.save();

				const chartHours = await testIntersectionChart.getChart('hour', 3, null);
				const chartDays = await testIntersectionChart.getChart('day', 3, null);

				assert.deepStrictEqual(chartHours, {
					a: [2, 0, 0],
					b: [1, 0, 0],
					aAndB: [0, 0, 0],
				});

				assert.deepStrictEqual(chartDays, {
					a: [2, 0, 0],
					b: [1, 0, 0],
					aAndB: [0, 0, 0],
				});
			});

			test('条件が満たされている場合にカウントされる', async () => {
				await testIntersectionChart.addA('alice');
				await testIntersectionChart.addA('bob');
				await testIntersectionChart.addB('carol');
				await testIntersectionChart.addB('alice');
				await testIntersectionChart.save();

				const chartHours = await testIntersectionChart.getChart('hour', 3, null);
				const chartDays = await testIntersectionChart.getChart('day', 3, null);

				assert.deepStrictEqual(chartHours, {
					a: [2, 0, 0],
					b: [2, 0, 0],
					aAndB: [1, 0, 0],
				});

				assert.deepStrictEqual(chartDays, {
					a: [2, 0, 0],
					b: [2, 0, 0],
					aAndB: [1, 0, 0],
				});
			});
		});
	});

	test('Federation compacts 48,000 events into distinct hosts by metric', async () => {
		const chart = new FederationChart(db, mock(), redisForTimelines, mock(), mock(), mock({ logger }));

		for (let i = 0; i < 16_000; i++) {
			await chart.deliverd(`remote-${i % 128}.example`, true);
			await chart.deliverd(`remote-${i % 32}.example`, false);
			await chart.inbox(`remote-${i % 64}.example`);
		}

		const pending = chart['pending'].get(null);
		assert.strictEqual(chart['pending'].size, 1);
		assert.ok(pending);
		assert.deepStrictEqual(Array.from(pending.deltas, ([metric, values]) => [metric, (values as Set<string>).size]), [
			['deliveredInstances', 128],
			['stalled', 32],
			['inboxInstances', 64],
		]);
		await chart.save();

		for (const span of ['hour', 'day'] as const) {
			const result = await chart.getChart(span, 1, null);
			assert.deepStrictEqual(result.deliveredInstances, [128]);
			assert.deepStrictEqual(result.stalled, [32]);
			assert.deepStrictEqual(result.inboxInstances, [64]);
		}
	});

	describe('Resync', () => {
		test('Can resync', async () => {
			testChart.total = 1;

			await testChart.resync();

			const chartHours = await testChart.getChart('hour', 3, null);
			const chartDays = await testChart.getChart('day', 3, null);

			assert.deepStrictEqual(chartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [1, 0, 0],
				},
			});

			assert.deepStrictEqual(chartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [1, 0, 0],
				},
			});
		});

		test('Can resync (2)', async () => {
			await testChart.increment();
			await testChart.save();

			clock.tick('01:00:00');

			testChart.total = 100;

			await testChart.resync();

			const chartHours = await testChart.getChart('hour', 3, null);
			const chartDays = await testChart.getChart('day', 3, null);

			assert.deepStrictEqual(chartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 1, 0],
					total: [100, 1, 0],
				},
			});

			assert.deepStrictEqual(chartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [100, 0, 0],
				},
			});
		});
	});
});

test('ChartManagementService.dispose flushes every chart after a rejection', async () => {
	const error = new Error('chart flush failed');
	const logger = mock<Logger>();
	const service = new ChartManagementService(
		mock(), mock(), mock(), mock(), mock(), mock(),
		mock(), mock(), mock(), mock(), mock(), mock(),
		mock<ChartLoggerService>({ logger }),
	);
	const saves = service['charts'].map(chart => vi.mocked(chart.save).mockResolvedValue(undefined));
	saves[0].mockRejectedValue(error);

	vi.stubEnv('NODE_ENV', 'production');
	try {
		await service.dispose();
	} finally {
		vi.unstubAllEnvs();
	}

	for (const save of saves) assert.strictEqual(save.mock.calls.length, 1);
	assert.deepStrictEqual(logger.error.mock.calls, [[error]]);
});
