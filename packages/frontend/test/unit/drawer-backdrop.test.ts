/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h, ref } from 'vue';
import XCommon from '@/ui/_common_/common.vue';

vi.mock('@@/js/config.js', () => ({ isSafeMode: false }));
vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/os.js', () => ({ popups: [] }));
vi.mock('@/preferences.js', () => ({ prefer: { s: { animation: false } } }));
vi.mock('@/ui/_common_/navbar.vue', () => ({ default: { render: () => null } }));
vi.mock('@/ui/_common_/notification.vue', () => ({ default: { render: () => null } }));
vi.mock('@/ui/_common_/stream-indicator.vue', () => ({ default: { render: () => null } }));
vi.mock('@/ui/_common_/widgets.vue', () => ({ default: { render: () => null } }));
vi.mock('@/ui/_common_/sw-inject.js', () => ({ swInject: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ pendingApiRequestsCount: 0 }));
vi.mock('@/utility/filter-muted-notification.js', () => ({ filterMutedNotification: vi.fn() }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn() }));
vi.mock('@/utility/unison-reload.js', () => ({ unisonReload: vi.fn() }));

afterEach(cleanup);

function renderDrawer(model: 'drawerMenuShowing' | 'widgetsShowing') {
	const showing = ref(true);
	const updateShowing = vi.fn((value: boolean) => {
		showing.value = value;
	});
	const onPageClick = vi.fn();
	const { container } = render(defineComponent({
		setup: () => () => [
			h('button', { onClick: onPageClick }, 'Open image'),
			h(XCommon, { [model]: showing.value, [`onUpdate:${model}`]: updateShowing }),
		],
	}));
	const getBackdrop = () => container.querySelector('._modalBg');
	const backdrop = getBackdrop();
	if (!backdrop) throw new Error('Expected the open drawer backdrop');
	return { backdrop, getBackdrop, updateShowing, onPageClick };
}

describe.each(['drawerMenuShowing', 'widgetsShowing'] as const)('%s backdrop', (model) => {
	test('stays over the page until the tap produces its click', async () => {
		const { backdrop, getBackdrop, updateShowing, onPageClick } = renderDrawer(model);

		await fireEvent.touchStart(backdrop);
		expect(getBackdrop()).toBe(backdrop);
		expect(updateShowing).not.toHaveBeenCalled();

		await fireEvent.touchEnd(backdrop);
		expect(getBackdrop()).toBe(backdrop);
		expect(updateShowing).not.toHaveBeenCalled();

		// The browser's tap click can still target the backdrop.
		await fireEvent.click(backdrop);
		expect(updateShowing).toHaveBeenCalledExactlyOnceWith(false);
		expect(getBackdrop()).toBeNull();
		expect(onPageClick).not.toHaveBeenCalled();
	});

	test('closes on mouse click without activating the page', async () => {
		const { backdrop, getBackdrop, updateShowing, onPageClick } = renderDrawer(model);

		await fireEvent.mouseDown(backdrop);
		await fireEvent.mouseUp(backdrop);
		expect(getBackdrop()).toBe(backdrop);

		await fireEvent.click(backdrop);
		expect(updateShowing).toHaveBeenCalledExactlyOnceWith(false);
		expect(getBackdrop()).toBeNull();
		expect(onPageClick).not.toHaveBeenCalled();
	});
});
