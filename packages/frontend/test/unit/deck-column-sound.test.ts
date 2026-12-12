/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, nextTick } from 'vue';
import type { Component, Ref } from 'vue';
import type { Column } from '@/deck.js';
import type { MenuItem } from '@/types/menu.js';
import type { SoundStore } from '@/preferences/def.js';
import AntennaColumn from '@/ui/deck/antenna-column.vue';
import ListColumn from '@/ui/deck/list-column.vue';

type TimelineProps = { sound?: boolean; customSound?: SoundStore | null };

const captured = vi.hoisted(() => ({
	timelineProps: null as TimelineProps | null,
	menu: null as MenuItem[] | null,
}));

const nextSoundSetting = vi.hoisted(() => ({ value: null as SoundStore | null }));

vi.mock('@/components/MkStreamingNotesTimeline.vue', () => ({
	default: defineComponent({
		props: ['src', 'antenna', 'list', 'withRenotes', 'sound', 'customSound'],
		setup(props) {
			return () => {
				captured.timelineProps = { sound: props.sound, customSound: props.customSound };
				return h('div');
			};
		},
		methods: { reloadTimeline: () => Promise.resolve() },
	}),
}));
vi.mock('@/ui/deck/column.vue', () => ({
	default: defineComponent({
		props: ['menu', 'column', 'isStacked', 'refresher'],
		setup(props, { slots }) {
			return () => {
				captured.menu = props.menu;
				return h('div', slots.default?.());
			};
		},
	}),
}));
vi.mock('@/deck.js', () => ({ updateColumn: vi.fn() }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/cache.js', () => ({ antennasCache: {}, userListsCache: {} }));
vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@/ui/deck/tl-note-notification.js', () => ({
	soundSettingsButton: vi.fn(async (soundSetting: Ref<SoundStore>) => {
		if (nextSoundSetting.value) soundSetting.value = nextSoundSetting.value;
	}),
}));

beforeEach(() => {
	captured.timelineProps = null;
	captured.menu = null;
	nextSoundSetting.value = null;
});

afterEach(cleanup);

const cases: { name: string; component: Component; column: Column }[] = [
	{
		name: 'antenna',
		component: AntennaColumn,
		column: { id: 'col-antenna', type: 'antenna', name: null, width: 300, antennaId: 'antenna-1', timelineNameCache: 'Antenna' },
	},
	{
		name: 'list',
		component: ListColumn,
		column: { id: 'col-list', type: 'list', name: null, width: 300, listId: 'list-1', timelineNameCache: 'List' },
	},
];

describe.each(cases)('$name deck column', ({ component, column }) => {
	test('plays the column sound setting for new notes', () => {
		const soundSetting: SoundStore = { type: 'syuilo/n-aec', volume: 0.5 };
		render(component, { props: { column: { ...column, soundSetting }, isStacked: false } });

		expect(captured.timelineProps).toEqual({ sound: true, customSound: soundSetting });
	});

	test('keeps the column silent by default instead of falling back to the global note sound', () => {
		render(component, { props: { column, isStacked: false } });

		expect(captured.timelineProps).toEqual({ sound: true, customSound: { type: null, volume: 1 } });
	});

	test('applies a sound changed from the column menu to the timeline', async () => {
		render(component, { props: { column, isStacked: false } });
		const changed: SoundStore = { type: 'syuilo/n-cea-4va', volume: 0.8 };
		nextSoundSetting.value = changed;

		const item = captured.menu?.find(x => 'icon' in x && x.icon === 'ti ti-bell');
		if (item == null || !('action' in item) || typeof item.action !== 'function') throw new Error('Expected the sound settings menu item');
		await item.action(new MouseEvent('click'));
		await nextTick();

		expect(captured.timelineProps).toEqual({ sound: true, customSound: changed });
	});
});
