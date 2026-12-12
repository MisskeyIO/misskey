/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, KeepAlive, nextTick, ref, Suspense } from 'vue';
import type * as Misskey from 'misskey-js';
import type { PageHeaderItem } from '@/types/page-header.js';
import { markNotificationsReadLocally, refreshCurrentAccount, updateCurrentAccountPartial } from '@/accounts.js';
import MkStreamingNotificationsTimeline from '@/components/MkStreamingNotificationsTimeline.vue';
import NotificationsPage from '@/pages/notifications.vue';
import NotificationsSettingsPage from '@/pages/settings/notifications.vue';
import { i18n } from '@/i18n.js';

const mocks = vi.hoisted(() => ({
	me: {} as Record<string, unknown>,
	misskeyApi: vi.fn(),
	apiWithDialog: vi.fn(),
	send: vi.fn(),
	channelHandlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('@/i.js', () => ({
	$i: mocks.me,
	ensureSignin: () => mocks.me,
}));

vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: mocks.misskeyApi,
	generateClientTransactionId: () => 'test-transaction',
}));

vi.mock('@/os.js', () => ({
	apiWithDialog: mocks.apiWithDialog,
	popup: vi.fn(),
	popupMenu: vi.fn(),
	success: vi.fn(),
	alert: vi.fn(),
}));

vi.mock('@/store.js', () => ({
	store: {
		s: { accountInfos: {}, accountTokens: {}, mutedReactions: [] },
		set: vi.fn(),
	},
}));

vi.mock('@/utility/unison-reload.js', () => ({
	unisonReload: vi.fn(),
	reloadChannel: { postMessage: vi.fn() },
}));

vi.mock('@/stream.js', () => ({
	useStream: () => ({
		send: mocks.send,
		useChannel: () => ({
			on: (type: string, handler: (payload: unknown) => void) => {
				mocks.channelHandlers.set(type, handler);
			},
			dispose: vi.fn(),
		}),
	}),
}));

vi.mock('@/page.js', () => ({ definePage: vi.fn() }));
vi.mock('@/components/MkNote.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkNotification.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkNotesTimeline.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkButton.vue', () => ({ default: { emits: ['click'], template: '<button @click="$emit(\'click\')"><slot/></button>' } }));
vi.mock('@/components/form/section.vue', () => ({ default: { template: '<div><slot/></div>' } }));
vi.mock('@/components/form/link.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkFolder.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkFeatureBanner.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkPushNotificationAllowButton.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkSwitch.vue', () => ({ default: { render: () => null } }));

function notification(id: string) {
	return {
		id,
		createdAt: '2026-12-01T00:00:00.000Z',
		type: 'test',
	} satisfies Extract<Misskey.entities.Notification, { type: 'test' }>;
}

function setUnread(count: number) {
	mocks.me.hasUnreadNotification = count > 0;
	mocks.me.unreadNotificationsCount = count;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => { resolve = r; });
	return { promise, resolve };
}

let visibilityState: DocumentVisibilityState = 'visible';

function setVisibility(state: DocumentVisibilityState) {
	visibilityState = state;
	window.document.dispatchEvent(new Event('visibilitychange'));
}

const timelineStubs = {
	MkLoading: true,
	MkError: true,
	MkResult: true,
};

async function flush() {
	for (let i = 0; i < 5; i++) {
		await Promise.resolve();
		await nextTick();
	}
}

beforeEach(() => {
	for (const key of Object.keys(mocks.me)) delete mocks.me[key];
	Object.assign(mocks.me, { id: 'user-id', token: 'user-token', name: 'old-name' });
	setUnread(4);
	mocks.channelHandlers.clear();
	visibilityState = 'visible';
	Object.defineProperty(window.document, 'visibilityState', {
		configurable: true,
		get: () => visibilityState,
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe('refreshCurrentAccount', () => {
	function mockPendingAccountFetch() {
		const response = deferred<Response>();
		vi.spyOn(window, 'fetch').mockImplementationOnce(() => response.promise);
		return (account: Record<string, unknown>) => response.resolve(new Response(JSON.stringify(account), { status: 200 }));
	}

	test('取得中に既読化された場合、遅れて返った古い未読数で上書きしない', async () => {
		const respond = mockPendingAccountFetch();
		const refreshing = refreshCurrentAccount();

		markNotificationsReadLocally();
		respond({ id: 'user-id', name: 'new-name', hasUnreadNotification: true, unreadNotificationsCount: 4 });
		await refreshing;

		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
		expect(mocks.me.name).toBe('new-name');
		expect(mocks.me.token).toBe('user-token');
	});

	test('取得中に readAllNotifications を受信した場合も古い未読数で上書きしない', async () => {
		const respond = mockPendingAccountFetch();
		const refreshing = refreshCurrentAccount();

		// main-boot の readAllNotifications ハンドラと同じ更新
		updateCurrentAccountPartial({ hasUnreadNotification: false, unreadNotificationsCount: 0 });
		respond({ id: 'user-id', name: 'new-name', hasUnreadNotification: true, unreadNotificationsCount: 4 });
		await refreshing;

		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('取得中に未読状態が変わらなければサーバーの未読数を反映する', async () => {
		setUnread(0);
		const respond = mockPendingAccountFetch();
		const refreshing = refreshCurrentAccount();

		respond({ id: 'user-id', name: 'new-name', hasUnreadNotification: true, unreadNotificationsCount: 2 });
		await refreshing;

		expect(mocks.me.hasUnreadNotification).toBe(true);
		expect(mocks.me.unreadNotificationsCount).toBe(2);
	});
});

describe('MkStreamingNotificationsTimeline', () => {
	test('通知取得に成功したら WebSocket イベントを待たずに未読バッジを消す', async () => {
		mocks.misskeyApi.mockResolvedValue([notification('n1')]);

		render(MkStreamingNotificationsTimeline, { global: { stubs: timelineStubs } });
		await flush();

		expect(mocks.misskeyApi).toHaveBeenCalledWith('i/notifications', expect.anything());
		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('通知取得に失敗したら未読バッジを残す', async () => {
		mocks.misskeyApi.mockRejectedValue(new Error('network'));

		render(MkStreamingNotificationsTimeline, { global: { stubs: timelineStubs } });
		await flush();

		expect(mocks.me.hasUnreadNotification).toBe(true);
		expect(mocks.me.unreadNotificationsCount).toBe(4);
	});

	test('<KeepAlive> から復帰したとき、画面外で届いた通知を既読にする', async () => {
		mocks.misskeyApi.mockResolvedValue([notification('n1')]);
		const showTimeline = ref(true);
		const Other = defineComponent({ name: 'OtherPage', render: () => null });
		const Host = defineComponent({
			render: () => h(KeepAlive, null, [showTimeline.value ? h(MkStreamingNotificationsTimeline) : h(Other)]),
		});

		render(Host, { global: { stubs: timelineStubs } });
		await flush();
		expect(mocks.send).not.toHaveBeenCalled();

		showTimeline.value = false;
		await flush();

		mocks.channelHandlers.get('notification')?.(notification('n2'));
		setUnread(1); // main-boot の unreadNotification ハンドラ相当
		expect(mocks.send).not.toHaveBeenCalled();

		showTimeline.value = true;
		await flush();

		expect(mocks.send).toHaveBeenCalledExactlyOnceWith('readNotification');
		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('タブが非表示から表示に戻ったとき、非表示中に届いた通知を既読にする', async () => {
		mocks.misskeyApi.mockResolvedValue([notification('n1')]);

		render(MkStreamingNotificationsTimeline, { global: { stubs: timelineStubs } });
		await flush();

		setVisibility('hidden');
		await flush();
		mocks.channelHandlers.get('notification')?.(notification('n2'));
		setUnread(1);
		expect(mocks.send).not.toHaveBeenCalled();

		setVisibility('visible');
		await flush();

		expect(mocks.send).toHaveBeenCalledExactlyOnceWith('readNotification');
		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('表示中に通知が届いたら即座に既読を送る', async () => {
		mocks.misskeyApi.mockResolvedValue([notification('n1')]);

		render(MkStreamingNotificationsTimeline, { global: { stubs: timelineStubs } });
		await flush();

		mocks.channelHandlers.get('notification')?.(notification('n2'));

		expect(mocks.send).toHaveBeenCalledExactlyOnceWith('readNotification');
	});

	async function flushNotifications() {
		const handler = mocks.channelHandlers.get('notificationFlushed');
		if (handler == null) throw new Error('notificationFlushed handler not registered');
		handler(undefined);
		await flush();
	}

	test('notificationFlushed による再読み込みで通知を取得できたら未読を 0 にする', async () => {
		mocks.misskeyApi.mockResolvedValueOnce([]).mockResolvedValueOnce([notification('n1')]);

		render(MkStreamingNotificationsTimeline, { global: { stubs: timelineStubs } });
		await flush();
		expect(mocks.me.unreadNotificationsCount).toBe(4);

		await flushNotifications();

		expect(mocks.misskeyApi).toHaveBeenCalledTimes(2);
		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('notificationFlushed による再読み込みが空配列なら未読を残す', async () => {
		mocks.misskeyApi.mockResolvedValueOnce([notification('n1')]).mockResolvedValueOnce([]);

		render(MkStreamingNotificationsTimeline, { global: { stubs: timelineStubs } });
		await flush();
		setUnread(3);

		await flushNotifications();

		expect(mocks.misskeyApi).toHaveBeenCalledTimes(2);
		expect(mocks.me.hasUnreadNotification).toBe(true);
		expect(mocks.me.unreadNotificationsCount).toBe(3);
	});
});

describe('通知ページの「すべて既読にする」', () => {
	function renderPage() {
		let actions: PageHeaderItem[] = [];
		const PageWithHeader = defineComponent({
			props: ['actions', 'tabs', 'tab', 'swipable'],
			setup(props: { actions: PageHeaderItem[] }) {
				return () => {
					actions = props.actions;
					return null;
				};
			},
		});
		render(NotificationsPage, { global: { stubs: { PageWithHeader } } });
		return () => {
			const action = actions.find(a => a.icon === 'ti ti-check');
			if (action == null) throw new Error('mark-all-as-read action not found');
			return action;
		};
	}

	test('成功したら WebSocket イベント未達でも未読バッジを消す', async () => {
		mocks.apiWithDialog.mockResolvedValue(undefined);
		const getAction = renderPage();

		await getAction().handler(new MouseEvent('click'));

		expect(mocks.apiWithDialog).toHaveBeenCalledExactlyOnceWith('notifications/mark-all-as-read', {});
		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('失敗したら未読バッジを残す', async () => {
		mocks.apiWithDialog.mockRejectedValue(new Error('failed'));
		const getAction = renderPage();

		await expect(getAction().handler(new MouseEvent('click'))).rejects.toThrow('failed');

		expect(mocks.me.hasUnreadNotification).toBe(true);
		expect(mocks.me.unreadNotificationsCount).toBe(4);
	});
});

describe('通知設定の「すべて既読にする」', () => {
	async function clickMarkAllAsRead() {
		mocks.me.notificationRecieveConfig = {};
		mocks.misskeyApi.mockResolvedValue([]);
		const errorHandler = vi.fn();
		// render() はラッパー要素を取り除くので、Suspense の解決先が残るように div で包む
		const Host = defineComponent({
			render: () => h('div', [h(Suspense, null, { default: () => h(NotificationsSettingsPage) })]),
		});
		const result = render(Host, {
			global: {
				config: { errorHandler },
				components: { MkA: { render: () => null } },
				stubs: {
					SearchMarker: { inheritAttrs: false, template: '<div><slot/></div>' },
					SearchText: true,
					SearchLabel: true,
				},
			},
		});
		(await result.findByText(i18n.ts.markAsReadAllNotifications)).click();
		await flush();

		expect(mocks.apiWithDialog).toHaveBeenCalledExactlyOnceWith('notifications/mark-all-as-read', {});
		return errorHandler;
	}

	test('API が成功したら未読を 0 にする', async () => {
		mocks.apiWithDialog.mockResolvedValue(undefined);

		const errorHandler = await clickMarkAllAsRead();

		expect(errorHandler).not.toHaveBeenCalled();
		expect(mocks.me.hasUnreadNotification).toBe(false);
		expect(mocks.me.unreadNotificationsCount).toBe(0);
	});

	test('API が失敗したら未読を残す', async () => {
		const error = new Error('failed');
		mocks.apiWithDialog.mockRejectedValue(error);

		const errorHandler = await clickMarkAllAsRead();

		expect(errorHandler).toHaveBeenCalledExactlyOnceWith(error, expect.anything(), expect.anything());
		expect(mocks.me.hasUnreadNotification).toBe(true);
		expect(mocks.me.unreadNotificationsCount).toBe(4);
	});
});
