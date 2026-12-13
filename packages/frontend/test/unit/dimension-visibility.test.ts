/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import type { Component } from 'vue';
import type { Column } from '@/deck.js';
import type { MenuItem } from '@/types/menu.js';
import { instance } from '@/instance.js';
import { isDimensionEnabled, maxDimension } from '@/utility/dimension.js';
import XChannelColumn from '@/ui/deck/channel-column.vue';
import XRoleTimelineColumn from '@/ui/deck/role-timeline-column.vue';

const captured = vi.hoisted(() => ({ menu: undefined as MenuItem[] | undefined }));

vi.mock('@/ui/deck/column.vue', async () => {
	const { defineComponent, h } = await import('vue');
	return {
		default: defineComponent({
			props: ['menu', 'column', 'isStacked', 'refresher'],
			setup(props, { slots }) {
				return () => {
					captured.menu = props.menu;
					return h('div', [h('header', slots.header?.()), slots.default?.()]);
				};
			},
		}),
	};
});
vi.mock('@/components/MkStreamingNotesTimeline.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkButton.vue', () => ({ default: { render: () => null } }));
vi.mock('@/deck.js', () => ({ updateColumn: vi.fn(), removeColumn: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn(), misskeyApiGet: vi.fn() }));
vi.mock('@/utility/achievements.js', () => ({ claimAchievement: vi.fn() }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfxFile: vi.fn() }));
vi.mock('@/ui/deck/tl-note-notification.js', () => ({ soundSettingsButton: vi.fn() }));
vi.mock('@/cache.js', () => ({ favoritedChannelsCache: { fetch: vi.fn(async () => []) } }));
vi.mock('@/os.js', () => ({ select: vi.fn(), post: vi.fn(), inputNumber: vi.fn(), alert: vi.fn() }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { dimension: 0 }, r: { dimension: { value: 0 } } } }));
vi.mock('@/i18n.js', () => ({
	updateI18n: vi.fn(),
	i18n: {
		ts: {
			role: 'Role',
			selectChannel: 'Select channel',
			dimension: 'Dimension',
			_deck: { newNoteNotificationSettings: 'Notification', _columns: { channel: 'Channel', roleTimeline: 'Role timeline' } },
		},
		tsx: { dimensionWithNumber: ({ dimension }: { dimension: number }) => `Dimension ${dimension}` },
	},
}));

function setDimensions(value: number | undefined) {
	(instance as { dimensions?: number }).dimensions = value;
}

describe('isDimensionEnabled / maxDimension', () => {
	afterEach(() => setDimensions(undefined));

	test('次元数が1のときは次元機能を無効とみなし、選べる最大値は0', () => {
		setDimensions(1);
		expect(isDimensionEnabled.value).toBe(false);
		expect(maxDimension.value).toBe(0);
	});

	test('次元数が2以上のときは有効で、最大値は次元数-1（off-by-one しない）', () => {
		setDimensions(2);
		expect(isDimensionEnabled.value).toBe(true);
		expect(maxDimension.value).toBe(1);

		setDimensions(10000);
		expect(isDimensionEnabled.value).toBe(true);
		expect(maxDimension.value).toBe(9999);
	});

	test('次元数が未取得のときは選択UIを残し、最大値は制限しない', () => {
		setDimensions(undefined);
		expect(isDimensionEnabled.value).toBe(true);
		expect(maxDimension.value).toBeUndefined();
	});
});

describe.each<[string, Component, Partial<Column>]>([
	['channel-column', XChannelColumn, { type: 'channel', channelId: 'channel-1', name: 'test' }],
	['role-timeline-column', XRoleTimelineColumn, { type: 'roleTimeline', roleId: 'role-1', name: 'test', timelineNameCache: 'test' }],
])('Deck %s', (_, columnComponent, columnProps) => {
	const root = document.createElement('div');
	let unmount: (() => void) | undefined;

	beforeEach(() => {
		captured.menu = undefined;
	});

	afterEach(() => {
		unmount?.();
		unmount = undefined;
		setDimensions(undefined);
	});

	function mount() {
		const column = { id: 'column-1', width: 300, dimension: 3, ...columnProps } as Column;
		const app = createApp(defineComponent(() => () => h(columnComponent, { column, isStacked: false })));
		app.mount(root);
		unmount = () => app.unmount();
	}

	const dimensionMenuTexts = () => (captured.menu ?? []).flatMap(item => 'text' in item && typeof item.text === 'string' && item.text.startsWith('Dimension') ? [item.text] : []);
	const badge = () => root.querySelector('header .ti-cube');

	test('次元数が1のサーバーでは次元メニューとバッジを表示しない', async () => {
		setDimensions(1);
		mount();
		await nextTick();
		expect(captured.menu).toBeDefined();
		expect(dimensionMenuTexts()).toEqual([]);
		expect(badge()).toBeNull();
	});

	test('次元数が2以上のサーバーでは次元メニューとバッジを表示する', async () => {
		setDimensions(10);
		mount();
		await nextTick();
		expect(dimensionMenuTexts()).toEqual(['Dimension 3']);
		expect(badge()).not.toBeNull();
	});

	test('サーバーの次元数が後から変わるとメニューが追従する', async () => {
		setDimensions(10);
		mount();
		await nextTick();
		expect(dimensionMenuTexts()).toEqual(['Dimension 3']);

		setDimensions(1);
		await nextTick();
		expect(dimensionMenuTexts()).toEqual([]);
		expect(badge()).toBeNull();
	});
});
