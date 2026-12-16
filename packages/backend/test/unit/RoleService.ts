/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { EventEmitter } from 'node:events';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { In } from 'typeorm';
import { describe, beforeEach, afterEach, test, expect, assert, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import { Test } from '@nestjs/testing';
import * as lolex from '@sinonjs/fake-timers';
import { GlobalModule } from '@/GlobalModule.js';
import { DEFAULT_POLICIES, RoleService } from '@/core/RoleService.js';
import {
	MiMeta,
	MiRole,
	MiRoleAssignment,
	MiUser,
	MiUserInlinePolicy,
	RoleAssignmentsRepository,
	RolesRepository,
	UsersRepository,
	UserInlinePoliciesRepository,
} from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { MetaService } from '@/core/MetaService.js';
import { genAidx } from '@/misc/id/aidx.js';
import { CacheService } from '@/core/CacheService.js';
import { IdService } from '@/core/IdService.js';
import { GlobalEventService, type InternalEventTypes } from '@/core/GlobalEventService.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';
import { NotificationService } from '@/core/NotificationService.js';
import { RoleCondFormulaValue } from '@/models/Role.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import type { Config } from '@/config.js';
import type { Redis } from 'ioredis';
import type { TestingModule } from '@nestjs/testing';
import type { Mocked } from 'vitest';

describe('RoleService assignment cache', () => {
	const assignment: MiRoleAssignment = {
		id: 'assignment-1', userId: 'user-1', roleId: 'role-1',
		createdAt: new Date(0), expiresAt: null, memo: null, user: null, role: null,
	};
	const redis = new EventEmitter();
	const findAssignments = vi.fn<RoleAssignmentsRepository['findBy']>();
	const findAssignment = vi.fn<RoleAssignmentsRepository['findOneBy']>();
	const findUpdatedAssignment = vi.fn<RoleAssignmentsRepository['findOneByOrFail']>();
	const updateAssignment = vi.fn<RoleAssignmentsRepository['update']>();
	const findRoles = vi.fn<RolesRepository['findBy']>();
	const publish = vi.fn(notify);
	const createNotification = vi.fn();
	let app: TestingModule;
	let service: RoleService;

	function notify<K extends keyof InternalEventTypes>(type: K, body: InternalEventTypes[K]) {
		redis.emit('message', 'internal', JSON.stringify({ channel: 'internal', message: { type, body } }));
	}

	beforeEach(async () => {
		findAssignments.mockReset().mockResolvedValue([]);
		findAssignment.mockReset().mockResolvedValue(assignment);
		findUpdatedAssignment.mockReset().mockResolvedValue(assignment);
		updateAssignment.mockReset().mockResolvedValue({ affected: 1, generatedMaps: [], raw: [] });
		findRoles.mockReset().mockResolvedValue([]);
		publish.mockClear();
		createNotification.mockClear();
		app = await Test.createTestingModule({
			providers: [
				RoleService,
				UserEntityService,
				{ provide: DI.config, useValue: { host: 'local', url: '' } },
				{ provide: DI.redisForSub, useValue: redis },
				{ provide: DI.roleAssignmentsRepository, useValue: {
					findBy: findAssignments, findOneBy: findAssignment, update: updateAssignment,
					findOneByOrFail: findUpdatedAssignment, insertOne: async () => assignment,
				} },
				{ provide: DI.rolesRepository, useValue: {
					findBy: findRoles, findOneByOrFail: async () => ({ isPublic: true }), update: vi.fn(),
				} },
				{ provide: DI.usersRepository, useValue: { findOneByOrFail: async () => ({ host: null }) } },
				{ provide: GlobalEventService, useValue: { publishInternalEvent: publish } },
				{ provide: NotificationService.name, useValue: { createNotification } },
				{ provide: CacheService, useValue: { findUserById: async (id: string) => ({ id }) } },
			],
		}).useMocker(() => mockDeep()).compile();
		service = app.get(RoleService);
		await service.onModuleInit();
	});

	afterEach(async () => {
		vi.useRealTimers();
		await app.close();
	});

	test.each(['userRoleAssigned', 'userRoleUnassigned'] as const)('一括取得でロール一覧を待つ間の %s を反映する', async type => {
		const roles = Promise.withResolvers<MiRole[]>();
		findRoles.mockReturnValueOnce(roles.promise);
		findAssignments.mockResolvedValueOnce(type === 'userRoleAssigned' ? [] : [assignment]);
		const prefetch = service.prefetchBadgeRoles(['user-1', 'user-2', 'user-1']);
		await setImmediate();
		notify(type, assignment);
		roles.resolve([]);
		await prefetch;

		expect(await service.getUserAssigns('user-1')).toEqual(type === 'userRoleAssigned' ? [assignment] : []);
		expect(await service.getUserAssigns('user-2')).toEqual([]);
		expect(findAssignments).toHaveBeenCalledExactlyOnceWith({ userId: In(['user-1', 'user-2']) });
	});

	test.each(['userRoleAssigned', 'userRoleUnassigned'] as const)('個別と一括の並行取得中の %s を両方に反映する', async type => {
		const rows = Promise.withResolvers<MiRoleAssignment[]>();
		findAssignments.mockReturnValueOnce(rows.promise);
		const single = service.getUserAssigns('user-1');
		const batch = service.prefetchBadgeRoles(['user-1', 'user-2']);
		await setImmediate();
		notify(type, assignment);
		rows.resolve(type === 'userRoleAssigned' ? [] : [assignment]);

		const expected = type === 'userRoleAssigned' ? [assignment] : [];
		expect(await single).toEqual(expected);
		await batch;
		expect(await service.getUserAssigns('user-1')).toEqual(expected);
		expect(await service.getUserAssigns('user-2')).toEqual([]);
		expect(findAssignments).toHaveBeenNthCalledWith(2, { userId: In(['user-2']) });
		expect(findAssignments).toHaveBeenCalledTimes(2);
	});

	test('割当取得中に削除されたロールのバッジを返さない', async () => {
		const role = Object.assign(new MiRole(), { id: 'role-1', name: 'deleted', asBadge: true, isPublic: true });
		findRoles.mockResolvedValueOnce([role]);
		await service.getRoles();
		const rows = Promise.withResolvers<MiRoleAssignment[]>();
		findAssignments.mockReturnValueOnce(rows.promise);
		const badges = service.getUserBadgeRoles('user-1', true);
		await setImmediate();
		expect(findAssignments).toHaveBeenCalledOnce();
		notify('roleDeleted', role);
		rows.resolve([assignment]);
		expect(await badges).toEqual([]);
		expect(findRoles).toHaveBeenCalledOnce();
	});

	test('取得結果に含まれる付与と連続する変更を二重に追加しない', async () => {
		const rows = Promise.withResolvers<MiRoleAssignment[]>();
		findAssignments.mockReturnValueOnce(rows.promise);
		const batch = service.prefetchBadgeRoles(['user-1']);
		const single = service.getUserAssigns('user-1');
		await setImmediate();
		notify('userRoleAssigned', assignment);
		notify('userRoleUnassigned', assignment);
		notify('userRoleAssigned', assignment);
		rows.resolve([assignment]);
		await batch;
		expect(await single).toEqual([assignment]);
		notify('userRoleAssigned', assignment);
		expect(await service.getUserAssigns('user-1')).toEqual([assignment]);
		expect(findAssignments).toHaveBeenCalledTimes(1);
	});

	test('一括取得中の変更後も公開範囲、表示順、期限と条件を再評価し、5分で再取得する', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const base = Object.assign(new MiRole(), { id: 'role-1', name: 'base', asBadge: true, isPublic: true, displayOrder: 1 });
		const hidden = Object.assign(new MiRole(), { id: 'role-2', name: 'hidden', asBadge: true, isPublic: false, displayOrder: 2 });
		const conditional = Object.assign(new MiRole(), {
			id: 'role-3', name: 'conditional', asBadge: true, isPublic: true, displayOrder: 3,
			target: 'conditional', condFormula: { type: 'roleAssignedTo', roleId: base.id },
		});
		findRoles.mockResolvedValueOnce([base, hidden, conditional]);
		const rows = Promise.withResolvers<MiRoleAssignment[]>();
		findAssignments.mockReturnValueOnce(rows.promise);
		const batch = service.prefetchBadgeRoles(['user-1', 'user-2']);
		await setImmediate();
		notify('userRoleAssigned', { ...assignment, expiresAt: new Date(Date.now() + 1000) });
		notify('userRoleAssigned', { ...assignment, id: 'assignment-2', roleId: hidden.id });
		notify('userRoleUnassigned', { ...assignment, id: 'assignment-3', userId: 'user-2' });
		rows.resolve([assignment, { ...assignment, id: 'assignment-3', userId: 'user-2' }]);
		await batch;

		const badges = async (publicOnly: boolean) => (await service.getUserBadgeRoles('user-1', publicOnly)).map(role => role.name);
		expect(await badges(true)).toEqual(['conditional', 'base']);
		expect(await badges(false)).toEqual(['conditional', 'hidden', 'base']);
		expect(await service.getUserAssigns('user-2')).toEqual([]);
		vi.advanceTimersByTime(1000);
		expect(await badges(false)).toEqual(['hidden']);
		vi.advanceTimersByTime(299000);
		await service.prefetchBadgeRoles(['user-1', 'user-2']);
		expect(findAssignments).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		await service.prefetchBadgeRoles(['user-1', 'user-2']);
		expect(findAssignments).toHaveBeenCalledTimes(2);
		expect(findRoles).toHaveBeenCalledTimes(1);
	});

	test('失敗後は取得中の通知を破棄して再取得できる', async () => {
		const error = new Error('query failed');
		findAssignments.mockRejectedValueOnce(error);
		const batch = service.prefetchBadgeRoles(['user-1', 'user-2']);
		notify('userRoleAssigned', assignment);
		await expect(batch).rejects.toBe(error);
		await service.prefetchBadgeRoles(['user-1', 'user-2']);
		expect(await service.getUserAssigns('user-1')).toEqual([]);
		expect(findAssignments).toHaveBeenNthCalledWith(2, { userId: In(['user-1', 'user-2']) });
		expect(findAssignments).toHaveBeenCalledTimes(2);
	});

	test('別の一括取得が失敗しても packMany は個別取得と再問い合わせを共有し、利用者とバッジを返す', async () => {
		const users = app.get(UserEntityService);
		users['roleService'] = service;
		users['customEmojiService'] = mockDeep<UserEntityService['customEmojiService']>({ populateEmojis: async () => ({}) });
		const user = new MiUser({ id: 'user-1', username: 'user-1', host: null, avatarDecorations: [], emojis: [] });
		const error = new Error('batch failed');
		findAssignments.mockRejectedValueOnce(error).mockResolvedValueOnce([assignment]);
		findRoles.mockResolvedValueOnce([Object.assign(new MiRole(), { id: 'role-1', name: 'badge', asBadge: true, isPublic: true })]);
		const [batch, packed, single] = await Promise.allSettled([
			service.prefetchBadgeRoles(['user-1', 'user-2']),
			users.packMany([user], null),
			service.getUserAssigns('user-1'),
		]);
		expect(batch).toEqual({ status: 'rejected', reason: error });
		expect(packed).toMatchObject({ status: 'fulfilled', value: [{ id: 'user-1', badgeRoles: [{ name: 'badge' }] }] });
		expect(single).toEqual({ status: 'fulfilled', value: [assignment] });
		expect(await service.getUserAssigns('user-1')).toEqual([assignment]);
		expect(findAssignments.mock.calls).toEqual([[{ userId: In(['user-1', 'user-2']) }], [{ userId: 'user-1' }]]);
		expect(findRoles).toHaveBeenCalledOnce();
	});

	test('個別の再問い合わせも失敗したら全員にその例外を返し、次の取得を妨げない', async () => {
		const batchError = new Error('batch failed');
		const retryError = new Error('retry failed');
		findAssignments.mockRejectedValueOnce(batchError).mockRejectedValueOnce(retryError).mockResolvedValueOnce([assignment]);
		await Promise.all([
			expect(service.prefetchBadgeRoles(['user-1'])).rejects.toBe(batchError),
			expect(service.getUserAssigns('user-1')).rejects.toBe(retryError),
			expect(service.getUserAssigns('user-1')).rejects.toBe(retryError),
		]);
		expect(findAssignments).toHaveBeenCalledTimes(2);
		expect(await service.getUserAssigns('user-1')).toEqual([assignment]);
		expect(findAssignments).toHaveBeenCalledTimes(3);
	});

	test('個別取得の失敗を一括取得と誤認して再試行しない', async () => {
		const error = new Error('single failed');
		findAssignments.mockRejectedValueOnce(error);
		await Promise.all([
			expect(service.getUserAssigns('user-1')).rejects.toBe(error),
			expect(service.getUserAssigns('user-1')).rejects.toBe(error),
		]);
		expect(findAssignments).toHaveBeenCalledExactlyOnceWith({ userId: 'user-1' });
	});

	test.each(['個別', '一括'])('一括取得の失敗後に別の%s取得が始まっていたら合流し、再失敗をそのまま返す', async kind => {
		const firstError = new Error('first batch failed');
		const nextError = new Error('next query failed');
		findAssignments.mockRejectedValueOnce(firstError).mockRejectedValueOnce(nextError);
		const first = service.prefetchBadgeRoles(['user-1']);
		// 個別取得のエラー処理より先に次のリクエストを開始する。
		const pending = service['pendingRoleAssignments'].get('user-1');
		assert.isDefined(pending);
		const next = pending.result.catch(async () => {
			if (kind === '個別') await service.getUserAssigns('user-1');
			else await service.prefetchBadgeRoles(['user-1', 'user-2']);
		});
		await Promise.all([
			expect(first).rejects.toBe(firstError),
			expect(next).rejects.toBe(nextError),
			expect(service.getUserAssigns('user-1')).rejects.toBe(nextError),
		]);
		expect(findAssignments.mock.calls).toEqual([
			[{ userId: In(['user-1']) }],
			[{ userId: kind === '個別' ? 'user-1' : In(['user-1', 'user-2']) }],
		]);
	});

	test.each([
		{ before: null, after: 1000 },
		{ before: 2000, after: 1000 },
		{ before: 1000, after: 2000 },
		{ before: 1000, after: null },
	])('有効な割当の期限を $before から $after に変更すると、付与通知なしでキャッシュを更新する', async ({ before, after }) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const existing = { ...assignment, expiresAt: before == null ? null : new Date(Date.now() + before) };
		const expiresAt = after == null ? null : new Date(Date.now() + after);
		findAssignment.mockResolvedValueOnce(existing);
		findAssignments.mockResolvedValueOnce([existing]);
		await service.prefetchBadgeRoles(['user-1']);
		await service.assign('user-1', 'role-1', null, expiresAt);

		const updated = { ...assignment, expiresAt };
		expect(await service.getUserAssigns('user-1')).toEqual([updated]);
		vi.advanceTimersByTime(1000);
		expect(await service.getUserAssigns('user-1')).toEqual(after === 1000 ? [] : [updated]);
		expect(findAssignments).toHaveBeenCalledOnce();
		expect(findUpdatedAssignment).not.toHaveBeenCalled();
		expect(updateAssignment).toHaveBeenCalledExactlyOnceWith(assignment.id, { expiresAt, memo: null });
		expect(publish).toHaveBeenCalledExactlyOnceWith('userRoleAssignmentUpdated', {
			id: assignment.id, userId: assignment.userId, expiresAt, memo: null,
		});
		expect(createNotification).not.toHaveBeenCalled();
	});

	test('一括取得と個別取得が待つ間に期限が延長されたら古い取得結果より更新を優先する', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const existing = { ...assignment, expiresAt: new Date(Date.now() + 1000) };
		const rows = Promise.withResolvers<MiRoleAssignment[]>();
		findAssignment.mockResolvedValueOnce(existing);
		findAssignments.mockReturnValueOnce(rows.promise);
		const batch = service.prefetchBadgeRoles(['user-1']);
		const single = service.getUserAssigns('user-1');
		await setImmediate();
		await service.assign('user-1', 'role-1', 'updated', null);
		vi.advanceTimersByTime(1000);
		rows.resolve([existing]);
		await batch;
		expect(await single).toEqual([{ ...assignment, memo: 'updated' }]);
		expect(await service.getUserAssigns('user-1')).toEqual([{ ...assignment, memo: 'updated' }]);
		expect(findAssignments).toHaveBeenCalledOnce();
		expect(createNotification).not.toHaveBeenCalled();
	});

	test('更新前に割当が削除されていたら変更を配信しない', async () => {
		updateAssignment.mockResolvedValueOnce({ affected: 0, generatedMaps: [], raw: [] });
		await service.assign('user-1', 'role-1', null, new Date(Date.now() + 1000));
		expect(publish).not.toHaveBeenCalled();
		expect(createNotification).not.toHaveBeenCalled();
	});

	test('取得中の期限変更は直前の付与を保持し、解除済みの割当は復活させない', async () => {
		const rows = Promise.withResolvers<MiRoleAssignment[]>();
		findAssignments.mockReturnValueOnce(rows.promise);
		const single = service.getUserAssigns('user-1');
		const updated = { ...assignment, expiresAt: new Date(Date.now() + 60000) };
		const other = { ...assignment, id: 'assignment-2', roleId: 'role-2' };
		notify('userRoleAssigned', assignment);
		notify('userRoleAssignmentUpdated', updated);
		notify('userRoleUnassigned', other);
		notify('userRoleAssignmentUpdated', other);
		rows.resolve([other]);
		expect(await single).toEqual([updated]);
		notify('userRoleUnassigned', assignment);
		notify('userRoleAssignmentUpdated', updated);
		expect(await service.getUserAssigns('user-1')).toEqual([]);
		expect(findAssignments).toHaveBeenCalledOnce();
	});

	test.each([null, { ...assignment, expiresAt: new Date(0) }])('新規付与または期限切れからの再付与では従来どおり通知する (%#)', async existing => {
		findAssignment.mockResolvedValueOnce(existing);
		await service.assign('user-1', 'role-1');
		expect(publish).toHaveBeenCalledExactlyOnceWith('userRoleAssigned', assignment);
		expect(createNotification).toHaveBeenCalledExactlyOnceWith('user-1', 'roleAssigned', { roleId: 'role-1' });
	});
});

describe('RoleService', () => {
	let app: TestingModule;
	let roleService: RoleService;
	let usersRepository: UsersRepository;
	let rolesRepository: RolesRepository;
	let roleAssignmentsRepository: RoleAssignmentsRepository;
	let userInlinePoliciesRepository: UserInlinePoliciesRepository;
	let meta: Mocked<MiMeta>;
	let notificationService: Mocked<NotificationService>;
	let clock: lolex.Clock;

	async function createUser(data: Partial<MiUser> = {}) {
		const un = secureRndstr(16);
		const x = await usersRepository.insert({
			id: genAidx(Date.now()),
			username: un,
			usernameLower: un,
			...data,
		});
		return await usersRepository.findOneByOrFail(x.identifiers[0]);
	}

	async function createRoot(data: Partial<MiUser> = {}) {
		const user = await createUser(data);
		meta.rootUserId = user.id;
		return user;
	}

	async function createRole(data: Partial<MiRole> = {}) {
		const x = await rolesRepository.insert({
			id: genAidx(Date.now()),
			updatedAt: new Date(),
			lastUsedAt: new Date(),
			name: '',
			description: '',
			...data,
		});
		return await rolesRepository.findOneByOrFail(x.identifiers[0]);
	}

	function createConditionalRole(condFormula: RoleCondFormulaValue, data: Partial<MiRole> = {}) {
		return createRole({
			name: `[conditional] ${condFormula.type}`,
			target: 'conditional',
			condFormula: condFormula,
			...data,
		});
	}

	async function assignRole(args: Partial<MiRoleAssignment>) {
		const id = genAidx(Date.now());
		const expiresAt = new Date();
		expiresAt.setDate(expiresAt.getDate() + 1);

		await roleAssignmentsRepository.insert({
			id,
			expiresAt,
			...args,
		});

		return await roleAssignmentsRepository.findOneByOrFail({ id });
	}

	async function createInlinePolicy(data: Partial<MiUserInlinePolicy> & Pick<MiUserInlinePolicy, 'userId'>) {
		const id = genAidx(Date.now());

		await userInlinePoliciesRepository.insert({
			id,
			userId: data.userId,
			policy: data.policy ?? 'driveCapacityMb',
			operation: data.operation ?? 'set',
			value: data.value ?? null,
			memo: data.memo ?? null,
		});

		return await userInlinePoliciesRepository.findOneByOrFail({ id });
	}

	function aidx() {
		return genAidx(Date.now());
	}

	beforeEach(async () => {
		clock = lolex.install({
			now: new Date(),
			toFake: ['Date'],
			shouldClearNativeTimers: true,
		});

		app = await Test.createTestingModule({
			imports: [
				GlobalModule,
			],
			providers: [
				RoleService,
				CacheService,
				IdService,
				GlobalEventService,
				UserEntityService,
				{
					provide: NotificationService,
					useFactory: () => ({
						createNotification: vi.fn(),
					}),
				},
				{
					provide: NotificationService.name,
					useExisting: NotificationService,
				},
			],
		})
			.useMocker((token) => {
				if (token === MetaService) {
					return { fetch: vi.fn() };
				}
				if (typeof token === 'function') {
					return mockDeep<typeof token>();
				}
			})
			.compile();

		app.enableShutdownHooks();

		roleService = app.get<RoleService>(RoleService);
		usersRepository = app.get<UsersRepository>(DI.usersRepository);
		rolesRepository = app.get<RolesRepository>(DI.rolesRepository);
		roleAssignmentsRepository = app.get<RoleAssignmentsRepository>(DI.roleAssignmentsRepository);
		userInlinePoliciesRepository = app.get<UserInlinePoliciesRepository>(DI.userInlinePoliciesRepository);

		meta = app.get<MiMeta>(DI.meta) as Mocked<MiMeta>;
		notificationService = app.get<NotificationService>(NotificationService) as Mocked<NotificationService>;

		await roleService.onModuleInit();
	});

	afterEach(async () => {
		clock.uninstall();

		/**
		 * Delete meta and roleAssignment first to avoid deadlock due to schema dependencies
		 * https://github.com/misskey-dev/misskey/issues/16783
		 */
		await app.get(DI.metasRepository).createQueryBuilder().delete().execute();
		await roleAssignmentsRepository.createQueryBuilder().delete().execute();
		await userInlinePoliciesRepository.createQueryBuilder().delete().execute();
		await Promise.all([
			usersRepository.createQueryBuilder().delete().execute(),
			rolesRepository.createQueryBuilder().delete().execute(),
		]);

		await app.close();
	});

	describe('getUserAssigns', () => {
		test('アサインされたロールを取得できる', async () => {
			const user = await createUser();
			const role1 = await createRole({ name: 'a' });
			const role2 = await createRole({ name: 'b' });

			await roleService.assign(user.id, role1.id);
			await roleService.assign(user.id, role2.id);

			const assigns = await roleService.getUserAssigns(user.id);
			expect(assigns).toHaveLength(2);
			expect(assigns.some(a => a.roleId === role1.id)).toBe(true);
			expect(assigns.some(a => a.roleId === role2.id)).toBe(true);
		});

		test('アサインされたロールの有効/期限切れパターンを取得できる', async () => {
			const user = await createUser();
			const roleNoExpiry = await createRole({ name: 'no-expires' });
			const roleNotExpired = await createRole({ name: 'not-expired' });
			const roleExpired = await createRole({ name: 'expired' });

			// expiresAtなし
			await roleService.assign(user.id, roleNoExpiry.id);

			// expiresAtあり（期限切れでない）
			const future = new Date(Date.now() + 1000 * 60 * 60); // +1 hour
			await roleService.assign(user.id, roleNotExpired.id, null, future);

			// expiresAtあり（期限切れ）
			await assignRole({ userId: user.id, roleId: roleExpired.id, expiresAt: new Date(Date.now() - 1000) });

			const assigns = await roleService.getUserAssigns(user.id);
			expect(assigns.some(a => a.roleId === roleNoExpiry.id)).toBe(true);
			expect(assigns.some(a => a.roleId === roleNotExpired.id)).toBe(true);
			expect(assigns.some(a => a.roleId === roleExpired.id)).toBe(false);
		});
	});

	describe('getUserRoles', () => {
		test('アサインされたロールとコンディショナルロールの両方が取得できる', async () => {
			const user = await createUser();
			const manualRole = await createRole({ name: 'manual role' });
			const conditionalRole = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			});
			await roleService.assign(user.id, manualRole.id);
			await roleService.assign(user.id, conditionalRole.id);

			const roles = await roleService.getUserRoles(user.id);
			expect(roles.some(r => r.id === manualRole.id)).toBe(true);
			expect(roles.some(r => r.id === conditionalRole.id)).toBe(true);
		});
	});

	describe('getUserPolicies', () => {
		test('instance default policies', async () => {
			const user = await createUser();
			meta.policies = {
				canManageCustomEmojis: false,
			};

			const result = await roleService.getUserPolicies(user.id);

			expect(result.canManageCustomEmojis).toBe(false);
		});

		test('instance default policies 2', async () => {
			const user = await createUser();
			meta.policies = {
				canManageCustomEmojis: true,
			};

			const result = await roleService.getUserPolicies(user.id);

			expect(result.canManageCustomEmojis).toBe(true);
		});

		test('with role', async () => {
			const user = await createUser();
			const role = await createRole({
				name: 'a',
				policies: {
					canManageCustomEmojis: {
						useDefault: false,
						priority: 0,
						value: true,
					},
				},
			});
			await roleService.assign(user.id, role.id);
			meta.policies = {
				canManageCustomEmojis: false,
			};

			const result = await roleService.getUserPolicies(user.id);

			expect(result.canManageCustomEmojis).toBe(true);
		});

		test('priority', async () => {
			const user = await createUser();
			const role1 = await createRole({
				name: 'role1',
				policies: {
					driveCapacityMb: {
						useDefault: false,
						priority: 0,
						value: 200,
					},
				},
			});
			const role2 = await createRole({
				name: 'role2',
				policies: {
					driveCapacityMb: {
						useDefault: false,
						priority: 1,
						value: 100,
					},
				},
			});
			await roleService.assign(user.id, role1.id);
			await roleService.assign(user.id, role2.id);
			meta.policies = {
				driveCapacityMb: 50,
			};

			const result = await roleService.getUserPolicies(user.id);

			expect(result.driveCapacityMb).toBe(100);
		});

		test('expired role', async () => {
			const user = await createUser();
			const role = await createRole({
				name: 'a',
				policies: {
					canManageCustomEmojis: {
						useDefault: false,
						priority: 0,
						value: true,
					},
				},
			});
			await roleService.assign(user.id, role.id, 'test', new Date(Date.now() + (1000 * 60 * 60 * 24)));
			meta.policies = {
				canManageCustomEmojis: false,
			};

			const result = await roleService.getUserPolicies(user.id);
			expect(result.canManageCustomEmojis).toBe(true);

			clock.tick('25:00:00');

			const resultAfter25h = await roleService.getUserPolicies(user.id);
			expect(resultAfter25h.canManageCustomEmojis).toBe(false);

			await roleService.assign(user.id, role.id);

			// ストリーミング経由で反映されるまでちょっと待つ
			clock.uninstall();
			await setTimeout(100);

			const resultAfter25hAgain = await roleService.getUserPolicies(user.id);
			expect(resultAfter25hAgain.canManageCustomEmojis).toBe(true);
		});

		test('インラインポリシーを上書き・加算できる', async () => {
			const user = await createUser();

			await createInlinePolicy({
				userId: user.id,
				policy: 'canHideAds',
				operation: 'set',
				value: true,
			});

			await createInlinePolicy({
				userId: user.id,
				policy: 'driveCapacityMb',
				operation: 'increment',
				value: 50,
			});

			const result = await roleService.getUserPolicies(user.id);

			expect(result.canHideAds).toBe(true);
			expect(result.driveCapacityMb).toBe(DEFAULT_POLICIES.driveCapacityMb + 50);
		});

		test.each([
			{ operation: 'set', delta: 10 },
			{ operation: 'set', delta: -10 },
			{ operation: 'increment', delta: -5 },
			{ operation: 'increment', delta: -20 },
		] as const)('インライン設定後もアップロードのサーバー上限を守る: $operation $delta', async ({ operation, delta }) => {
			const user = await createUser();
			const serverMax = Math.floor(app.get<Config>(DI.config).maxFileSize / (1024 * 1024));
			meta.policies = { maxFileSizeMb: serverMax + 10 };
			await createInlinePolicy({
				userId: user.id,
				policy: 'maxFileSizeMb',
				operation,
				value: operation === 'set' ? serverMax + delta : delta,
			});

			const result = await roleService.getUserPolicies(user.id);
			expect(result.maxFileSizeMb).toBe(Math.min(serverMax, serverMax + delta + (operation === 'increment' ? 10 : 0)));
		});

		test('内部イベントでインラインポリシーのキャッシュを更新する', async () => {
			const user = await createUser();

			const inlinePolicy = await createInlinePolicy({
				userId: user.id,
				policy: 'canHideAds',
				operation: 'set',
				value: true,
			});

			const initial = await roleService.getUserPolicies(user.id);
			expect(initial.canHideAds).toBe(true);

			await userInlinePoliciesRepository.update({ id: inlinePolicy.id }, { value: false });

			app.get<Redis>(DI.redisForSub).emit('message', app.get<Config>(DI.config).host, JSON.stringify({
				channel: 'internal',
				message: {
					type: 'userInlinePoliciesUpdated',
					body: { userId: user.id },
				},
			}));

			const updated = await roleService.getUserPolicies(user.id);
			expect(updated.canHideAds).toBe(false);
		});

		test('role with no policy set', async () => {
			const user = await createUser();
			const roleWithPolicy = await createRole({
				name: 'roleWithPolicy',
				policies: {
					pinLimit: {
						useDefault: false,
						priority: 0,
						value: 10,
					},
				},
			});
			const roleWithoutPolicy = await createRole({
				name: 'roleWithoutPolicy',
				policies: {}, // ポリシーが空
			});
			await roleService.assign(user.id, roleWithPolicy.id);
			await roleService.assign(user.id, roleWithoutPolicy.id);
			meta.policies = {
				pinLimit: 5,
			};

			const result = await roleService.getUserPolicies(user.id);

			// roleWithoutPolicy は default 値 (5) を使い、roleWithPolicy の 10 と比較して大きい方が採用される
			expect(result.pinLimit).toBe(10);
		});
	});

	describe('getUserBadgeRoles', () => {
		test('一括取得は未取得のユーザーだけを選び、キャッシュ中も期限と条件付きバッジを再評価する', async () => {
			const [warm, target, other] = await Promise.all([createUser(), createUser(), createUser()]);
			const base = await createRole({ name: 'base', asBadge: false });
			await createConditionalRole({ id: aidx(), type: 'roleAssignedTo', roleId: base.id }, {
				name: 'conditional', asBadge: true, isPublic: true,
			});
			await assignRole({ userId: target.id, roleId: base.id, expiresAt: new Date(Date.now() + 1000) });
			await roleService.getUserAssigns(warm.id);
			const find = vi.spyOn(roleAssignmentsRepository, 'findBy');
			await roleService.prefetchBadgeRoles([warm.id, target.id, other.id, target.id]);
			expect(find).toHaveBeenCalledExactlyOnceWith({ userId: In([target.id, other.id]) });
			expect((await roleService.getUserBadgeRoles(target.id, true)).map(role => role.name)).toEqual(['conditional']);
			expect(await roleService.getUserBadgeRoles(other.id, true)).toEqual([]);
			clock.tick(1000);
			expect(await roleService.getUserBadgeRoles(target.id, true)).toEqual([]);
			await roleService.prefetchBadgeRoles([target.id, other.id]);
			expect(find).toHaveBeenCalledTimes(1);
		});

		test('手動アサイン済みのバッジロールのみが返る', async () => {
			const user = await createUser();
			const badgeRole = await createRole({ name: 'badge', asBadge: true });
			const normalRole = await createRole({ name: 'normal', asBadge: false });

			await roleService.assign(user.id, badgeRole.id);
			await roleService.assign(user.id, normalRole.id);

			const roles = await roleService.getUserBadgeRoles(user.id, false);
			expect(roles.some(r => r.name === badgeRole.name)).toBe(true);
			expect(roles.some(r => r.name === normalRole.name)).toBe(false);
		});

		test('コンディショナルなバッジロールが条件一致で返る', async () => {
			const user = await createUser({ isBot: true });
			const condBadgeRole = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			}, { asBadge: true, name: 'cond-badge' });
			const condNonBadgeRole = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			}, { asBadge: false, name: 'cond-non-badge' });

			const roles = await roleService.getUserBadgeRoles(user.id, false);
			expect(roles.some(r => r.name === condBadgeRole.name)).toBe(true);
			expect(roles.some(r => r.name === condNonBadgeRole.name)).toBe(false);
		});

		test('roleAssignedTo 条件のバッジロール: アサイン有無で変化する', async () => {
			const [user1, user2] = await Promise.all([createUser(), createUser()]);
			const manualRole = await createRole({ name: 'manual' });
			const condBadgeRole = await createConditionalRole({
				id: aidx(),
				type: 'roleAssignedTo',
				roleId: manualRole.id,
			}, { asBadge: true, name: 'assigned-badge' });

			await roleService.assign(user2.id, manualRole.id);

			const [roles1, roles2] = await Promise.all([
				roleService.getUserBadgeRoles(user1.id, false),
				roleService.getUserBadgeRoles(user2.id, false),
			]);
			expect(roles1.some(r => r.name === condBadgeRole.name)).toBe(false);
			expect(roles2.some(r => r.name === condBadgeRole.name)).toBe(true);
		});

		test('期限切れのバッジロールは除外される', async () => {
			const user = await createUser();
			const roleNoExpiry = await createRole({ name: 'no-exp', asBadge: true });
			const roleNotExpired = await createRole({ name: 'not-expired', asBadge: true });
			const roleExpired = await createRole({ name: 'expired', asBadge: true });

			// expiresAt なし
			await roleService.assign(user.id, roleNoExpiry.id);

			// expiresAt あり（期限切れでない）
			const future = new Date(Date.now() + 1000 * 60 * 60); // +1 hour
			await roleService.assign(user.id, roleNotExpired.id, null, future);

			// expiresAt あり（期限切れ）
			await assignRole({ userId: user.id, roleId: roleExpired.id, expiresAt: new Date(Date.now() - 1000) });

			const rolesBefore = await roleService.getUserBadgeRoles(user.id, false);
			expect(rolesBefore.some(r => r.name === roleNoExpiry.name)).toBe(true);
			expect(rolesBefore.some(r => r.name === roleNotExpired.name)).toBe(true);
			expect(rolesBefore.some(r => r.name === roleExpired.name)).toBe(false);

			// 時間経過で roleNotExpired を失効させる
			clock.tick('02:00:00');
			const rolesAfter = await roleService.getUserBadgeRoles(user.id, false);
			expect(rolesAfter.some(r => r.name === roleNoExpiry.name)).toBe(true);
			expect(rolesAfter.some(r => r.name === roleNotExpired.name)).toBe(false);
		});
	});

	describe('getModeratorIds', () => {
		test('includeAdmins = false, includeRoot = false, excludeExpire = false', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, _rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: false,
				includeRoot: false,
				excludeExpire: false,
			});
			expect(result).toEqual([modeUser1.id, modeUser2.id]);
		});

		test('includeAdmins = false, includeRoot = false, excludeExpire = true', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, _rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: false,
				includeRoot: false,
				excludeExpire: true,
			});
			expect(result).toEqual([modeUser1.id]);
		});

		test('includeAdmins = true, includeRoot = false, excludeExpire = false', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, _rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: true,
				includeRoot: false,
				excludeExpire: false,
			});
			expect(result).toEqual([adminUser1.id, adminUser2.id, modeUser1.id, modeUser2.id]);
		});

		test('includeAdmins = true, includeRoot = false, excludeExpire = true', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, _rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: true,
				includeRoot: false,
				excludeExpire: true,
			});
			expect(result).toEqual([adminUser1.id, modeUser1.id]);
		});

		test('includeAdmins = false, includeRoot = true, excludeExpire = false', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: false,
				includeRoot: true,
				excludeExpire: false,
			});
			expect(result).toEqual([modeUser1.id, modeUser2.id, rootUser.id]);
		});

		test('includeAdmins = false, includeRoot = true, excludeExpire = true', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: false,
				includeRoot: true,
				excludeExpire: false,
			});
			expect(result).toEqual([modeUser1.id, modeUser2.id, rootUser.id]);
		});

		test('includeAdmins = true, includeRoot = true, excludeExpire = false', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: true,
				includeRoot: true,
				excludeExpire: false,
			});
			expect(result).toEqual([adminUser1.id, adminUser2.id, modeUser1.id, modeUser2.id, rootUser.id]);
		});

		test('includeAdmins = true, includeRoot = true, excludeExpire = true', async () => {
			const [adminUser1, adminUser2, modeUser1, modeUser2, normalUser1, normalUser2, rootUser] = await Promise.all([
				createUser(), createUser(), createUser(), createUser(), createUser(), createUser(), createRoot(),
			]);

			const role1 = await createRole({ name: 'admin', isAdministrator: true });
			const role2 = await createRole({ name: 'moderator', isModerator: true });
			const role3 = await createRole({ name: 'normal' });

			await Promise.all([
				assignRole({ userId: adminUser1.id, roleId: role1.id }),
				assignRole({ userId: adminUser2.id, roleId: role1.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: modeUser1.id, roleId: role2.id }),
				assignRole({ userId: modeUser2.id, roleId: role2.id, expiresAt: new Date(Date.now() - 1000) }),
				assignRole({ userId: normalUser1.id, roleId: role3.id }),
				assignRole({ userId: normalUser2.id, roleId: role3.id, expiresAt: new Date(Date.now() - 1000) }),
			]);

			const result = await roleService.getModeratorIds({
				includeAdmins: true,
				includeRoot: true,
				excludeExpire: true,
			});
			expect(result).toEqual([adminUser1.id, modeUser1.id, rootUser.id]);
		});
	});

	describe('getAdministratorIds', () => {
		test('should return only user IDs with administrator roles', async () => {
			const adminUser1 = await createUser();
			const adminUser2 = await createUser();
			const normalUser = await createUser();
			const moderatorUser = await createUser();

			const adminRole = await createRole({ name: 'admin', isAdministrator: true, isModerator: false });
			const moderatorRole = await createRole({ name: 'moderator', isModerator: true, isAdministrator: false });
			const normalRole = await createRole({ name: 'normal', isAdministrator: false, isModerator: false });

			await roleService.assign(adminUser1.id, adminRole.id);
			await roleService.assign(adminUser2.id, adminRole.id);
			await roleService.assign(moderatorUser.id, moderatorRole.id);
			await roleService.assign(normalUser.id, normalRole.id);

			const adminIds = await roleService.getAdministratorIds();

			// sort for deterministic order
			adminIds.sort();
			const expectedIds = [adminUser1.id, adminUser2.id].sort();

			expect(adminIds).toEqual(expectedIds);
		});

		test('should return an empty array if no users have administrator roles', async () => {
			const normalUser = await createUser();
			const normalRole = await createRole({ name: 'normal', isAdministrator: false });
			await roleService.assign(normalUser.id, normalRole.id);

			const adminIds = await roleService.getAdministratorIds();

			expect(adminIds).toHaveLength(0);
		});

		test('should return an empty array if there are no administrator roles defined', async () => {
			await createUser(); // create user to ensure not empty db
			const adminIds = await roleService.getAdministratorIds();
			expect(adminIds).toHaveLength(0);
		});

		test('should not include duplicate user IDs if a user has multiple administrator roles', async () => {
			const adminUser = await createUser();
			const adminRole1 = await createRole({ name: 'admin1', isAdministrator: true });
			const adminRole2 = await createRole({ name: 'admin2', isAdministrator: true });

			await roleService.assign(adminUser.id, adminRole1.id);
			await roleService.assign(adminUser.id, adminRole2.id);

			const adminIds = await roleService.getAdministratorIds();

			expect(adminIds).toEqual([adminUser.id]);
		});

		// TODO: rootユーザーは現在実装に含まれていないため、テストもそれに倣う
		test('should not include the root user', async () => {
			const rootUser = await createUser();
			meta.rootUserId = rootUser.id;

			const adminIds = await roleService.getAdministratorIds();

			expect(adminIds).not.toContain(rootUser.id);
		});
	});

	describe('conditional role', () => {
		test('～かつ～', async () => {
			const [user1, user2, user3, user4] = await Promise.all([
				createUser({ isBot: true, isCat: false, isSuspended: false }),
				createUser({ isBot: false, isCat: true, isSuspended: false }),
				createUser({ isBot: true, isCat: true, isSuspended: false }),
				createUser({ isBot: false, isCat: false, isSuspended: true }),
			]);
			const role1 = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			});
			const role2 = await createConditionalRole({
				id: aidx(),
				type: 'isCat',
			});
			await createConditionalRole({
				id: aidx(),
				type: 'isSuspended',
			});
			const role4 = await createConditionalRole({
				id: aidx(),
				type: 'and',
				values: [role1.condFormula, role2.condFormula],
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			const actual4 = await roleService.getUserRoles(user4.id);
			expect(actual1.some(r => r.id === role4.id)).toBe(false);
			expect(actual2.some(r => r.id === role4.id)).toBe(false);
			expect(actual3.some(r => r.id === role4.id)).toBe(true);
			expect(actual4.some(r => r.id === role4.id)).toBe(false);
		});

		test('～または～', async () => {
			const [user1, user2, user3, user4] = await Promise.all([
				createUser({ isBot: true, isCat: false, isSuspended: false }),
				createUser({ isBot: false, isCat: true, isSuspended: false }),
				createUser({ isBot: true, isCat: true, isSuspended: false }),
				createUser({ isBot: false, isCat: false, isSuspended: true }),
			]);
			const role1 = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			});
			const role2 = await createConditionalRole({
				id: aidx(),
				type: 'isCat',
			});
			await createConditionalRole({
				id: aidx(),
				type: 'isSuspended',
			});
			const role4 = await createConditionalRole({
				id: aidx(),
				type: 'or',
				values: [role1.condFormula, role2.condFormula],
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			const actual4 = await roleService.getUserRoles(user4.id);
			expect(actual1.some(r => r.id === role4.id)).toBe(true);
			expect(actual2.some(r => r.id === role4.id)).toBe(true);
			expect(actual3.some(r => r.id === role4.id)).toBe(true);
			expect(actual4.some(r => r.id === role4.id)).toBe(false);
		});

		test('～ではない', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ isBot: true, isCat: false, isSuspended: false }),
				createUser({ isBot: false, isCat: true, isSuspended: false }),
				createUser({ isBot: true, isCat: true, isSuspended: false }),
			]);
			const role1 = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			});
			await createConditionalRole({
				id: aidx(),
				type: 'isCat',
			});
			const role4 = await createConditionalRole({
				id: aidx(),
				type: 'not',
				value: role1.condFormula,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role4.id)).toBe(false);
			expect(actual2.some(r => r.id === role4.id)).toBe(true);
			expect(actual3.some(r => r.id === role4.id)).toBe(false);
		});

		test('マニュアルロールにアサイン済み', async () => {
			const [user1, user2, role1] = await Promise.all([
				createUser(),
				createUser(),
				createRole({
					name: 'manual role',
				}),
			]);
			const role2 = await createConditionalRole({
				id: aidx(),
				type: 'roleAssignedTo',
				roleId: role1.id,
			});
			await roleService.assign(user2.id, role1.id);

			const [u1role, u2role] = await Promise.all([
				roleService.getUserRoles(user1.id),
				roleService.getUserRoles(user2.id),
			]);
			expect(u1role.some(r => r.id === role2.id)).toBe(false);
			expect(u2role.some(r => r.id === role2.id)).toBe(true);
		});

		test('ローカルユーザのみ', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ host: null }),
				createUser({ host: 'example.com' }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isLocal',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(true);
			expect(actual2.some(r => r.id === role.id)).toBe(false);
		});

		test('リモートユーザのみ', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ host: null }),
				createUser({ host: 'example.com' }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isRemote',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
		});

		test('サスペンド済みユーザである', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ isSuspended: false }),
				createUser({ isSuspended: true }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isSuspended',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
		});

		test('鍵アカウントユーザである', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ isLocked: false }),
				createUser({ isLocked: true }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isLocked',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
		});

		test('botユーザである', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ isBot: false }),
				createUser({ isBot: true }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isBot',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
		});

		test('猫である', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ isCat: false }),
				createUser({ isCat: true }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isCat',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
		});

		test('「ユーザを見つけやすくする」が有効なアカウント', async () => {
			const [user1, user2] = await Promise.all([
				createUser({ isExplorable: false }),
				createUser({ isExplorable: true }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'isExplorable',
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
		});

		test('ユーザが作成されてから指定期間経過した', async () => {
			const base = new Date();
			base.setMinutes(base.getMinutes() - 5);

			const d1 = new Date(base);
			const d2 = new Date(base);
			const d3 = new Date(base);
			d1.setSeconds(d1.getSeconds() - 1);
			d3.setSeconds(d3.getSeconds() + 1);

			const [user1, user2, user3] = await Promise.all([
				// 4:59
				createUser({ id: genAidx(d1.getTime()) }),
				// 5:00
				createUser({ id: genAidx(d2.getTime()) }),
				// 5:01
				createUser({ id: genAidx(d3.getTime()) }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'createdLessThan',
				// 5 minutes
				sec: 300,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(false);
			expect(actual3.some(r => r.id === role.id)).toBe(true);
		});

		test('ユーザが作成されてから指定期間経っていない', async () => {
			const base = new Date();
			base.setMinutes(base.getMinutes() - 5);

			const d1 = new Date(base);
			const d2 = new Date(base);
			const d3 = new Date(base);
			d1.setSeconds(d1.getSeconds() - 1);
			d3.setSeconds(d3.getSeconds() + 1);

			const [user1, user2, user3] = await Promise.all([
				// 4:59
				createUser({ id: genAidx(d1.getTime()) }),
				// 5:00
				createUser({ id: genAidx(d2.getTime()) }),
				// 5:01
				createUser({ id: genAidx(d3.getTime()) }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'createdMoreThan',
				// 5 minutes
				sec: 300,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(true);
			expect(actual2.some(r => r.id === role.id)).toBe(false);
			expect(actual3.some(r => r.id === role.id)).toBe(false);
		});

		test('フォロワー数が指定値以下', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ followersCount: 99 }),
				createUser({ followersCount: 100 }),
				createUser({ followersCount: 101 }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'followersLessThanOrEq',
				value: 100,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(true);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
			expect(actual3.some(r => r.id === role.id)).toBe(false);
		});

		test('フォロワー数が指定値以下', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ followersCount: 99 }),
				createUser({ followersCount: 100 }),
				createUser({ followersCount: 101 }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'followersMoreThanOrEq',
				value: 100,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
			expect(actual3.some(r => r.id === role.id)).toBe(true);
		});

		test('フォロー数が指定値以下', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ followingCount: 99 }),
				createUser({ followingCount: 100 }),
				createUser({ followingCount: 101 }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'followingLessThanOrEq',
				value: 100,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(true);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
			expect(actual3.some(r => r.id === role.id)).toBe(false);
		});

		test('フォロー数が指定値以上', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ followingCount: 99 }),
				createUser({ followingCount: 100 }),
				createUser({ followingCount: 101 }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'followingMoreThanOrEq',
				value: 100,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
			expect(actual3.some(r => r.id === role.id)).toBe(true);
		});

		test('ノート数が指定値以下', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ notesCount: 9 }),
				createUser({ notesCount: 10 }),
				createUser({ notesCount: 11 }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'notesLessThanOrEq',
				value: 10,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(true);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
			expect(actual3.some(r => r.id === role.id)).toBe(false);
		});

		test('ノート数が指定値以上', async () => {
			const [user1, user2, user3] = await Promise.all([
				createUser({ notesCount: 9 }),
				createUser({ notesCount: 10 }),
				createUser({ notesCount: 11 }),
			]);
			const role = await createConditionalRole({
				id: aidx(),
				type: 'notesMoreThanOrEq',
				value: 10,
			});

			const actual1 = await roleService.getUserRoles(user1.id);
			const actual2 = await roleService.getUserRoles(user2.id);
			const actual3 = await roleService.getUserRoles(user3.id);
			expect(actual1.some(r => r.id === role.id)).toBe(false);
			expect(actual2.some(r => r.id === role.id)).toBe(true);
			expect(actual3.some(r => r.id === role.id)).toBe(true);
		});
	});

	describe('assign', () => {
		test('公開ロールの場合は通知される', async () => {
			const user = await createUser();
			const role = await createRole({
				isPublic: true,
				name: 'a',
			});

			await roleService.assign(user.id, role.id);

			clock.uninstall();
			await setTimeout(100);

			const assignments = await roleAssignmentsRepository.find({
				where: {
					userId: user.id,
					roleId: role.id,
				},
			});
			expect(assignments).toHaveLength(1);

			expect(notificationService.createNotification.mock.lastCall?.slice(0, 3)).toEqual([
				user.id,
				'roleAssigned',
				{ roleId: role.id },
			]);
		});

		test('非公開ロールの場合は通知されない', async () => {
			const user = await createUser();
			const role = await createRole({
				isPublic: false,
				name: 'a',
			});

			await roleService.assign(user.id, role.id);

			clock.uninstall();
			await setTimeout(100);

			const assignments = await roleAssignmentsRepository.find({
				where: {
					userId: user.id,
					roleId: role.id,
				},
			});
			expect(assignments).toHaveLength(1);

			expect(notificationService.createNotification).not.toHaveBeenCalled();
		});
	});
});
