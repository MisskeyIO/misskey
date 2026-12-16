/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import MkPullToRefresh from '@/components/MkPullToRefresh.vue';

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

function renderPullToRefresh() {
	vi.useFakeTimers();
	const refresher = vi.fn(async () => {});
	const { container, emitted } = render(MkPullToRefresh, {
		props: { refresher },
		attrs: { style: 'overflow-y: auto' },
	});
	const root = container.firstElementChild;
	if (!root) throw new Error('Expected a pull-to-refresh root');
	return { root, refresher, emitted };
}

test.each([
	{ name: 'primary', button: 0, buttons: 1 },
	{ name: 'middle', button: 1, buttons: 4 },
])('a $name mouse drag does not trigger pull-to-refresh', async ({ button, buttons }) => {
	const { root, refresher, emitted } = renderPullToRefresh();
	const mouseDown = new MouseEvent('mousedown', { button, buttons, screenY: 100, bubbles: true, cancelable: true });

	await fireEvent(root, mouseDown);
	await fireEvent.mouseMove(root, { buttons, screenY: 400 });
	await fireEvent.mouseUp(root, { button, screenY: 400 });
	await vi.runAllTimersAsync();

	expect.soft(mouseDown.defaultPrevented).toBe(false);
	expect.soft(refresher).not.toHaveBeenCalled();
	expect(emitted('refresh')).toBeUndefined();
});

test('a downward touch gesture refreshes on release', async () => {
	const { root, refresher, emitted } = renderPullToRefresh();

	await fireEvent.touchStart(root, { touches: [{ screenY: 100 }] });
	await fireEvent.touchMove(root, { touches: [{ screenY: 400 }] });
	expect(refresher).not.toHaveBeenCalled();

	await fireEvent.touchEnd(root);
	await vi.runAllTimersAsync();

	expect(refresher).toHaveBeenCalledTimes(1);
	expect(emitted('refresh')).toEqual([[]]);
});
