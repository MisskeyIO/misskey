/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, h, nextTick, useTemplateRef, withDirectives } from 'vue';
import type { Ref } from 'vue';
import { tooltipDirective } from '@/directives/tooltip.js';
import { useTooltip } from '@/composables/use-tooltip.js';

const popup = vi.hoisted(() => vi.fn((_component: unknown, _props: { showing: Ref<boolean> }) => ({ dispose: vi.fn() })));

vi.mock('@/os.js', () => ({ popup, alert: vi.fn() }));
// The directive picks touch or mouse events once, when it loads.
vi.mock('@/utility/touch.js', () => ({ isTouchUsing: true }));

let cleanup: (() => void) | undefined;

async function mountTouchTooltip(mode: 'directive' | 'composable') {
	const scroller = document.createElement('div');
	const host = document.createElement('div');
	const sibling = document.createElement('div');
	scroller.append(host);
	document.body.append(scroller, sibling);
	const onShow = vi.fn<(showing: Ref<boolean>) => void>();
	const app = createApp({
		setup() {
			if (mode === 'composable') useTooltip(useTemplateRef<HTMLElement>('anchor'), onShow, 100);
			return () => {
				const anchor = h('button', { ref: 'anchor' }, 'Anchor');
				return mode === 'directive' ? withDirectives(anchor, [[tooltipDirective, 'Tooltip']]) : anchor;
			};
		},
	});
	app.mount(host);
	cleanup = () => {
		app.unmount();
		scroller.remove();
		sibling.remove();
		cleanup = undefined;
	};
	await nextTick();
	const idleTimerCount = vi.getTimerCount();
	const anchor = host.querySelector('button');
	if (anchor == null) throw new Error('Tooltip anchor did not mount');
	// Touch never reports hover, so the tooltip must not depend on it.
	vi.spyOn(anchor, 'matches').mockReturnValue(false);

	const position = { left: 100, top: 300 };
	vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() => new DOMRect(position.left, position.top, 40, 20));
	const scrollTimeline = (dx: number, dy: number) => {
		position.left -= dx;
		position.top -= dy;
		scroller.dispatchEvent(new Event('scroll'));
	};

	return {
		press: () => anchor.dispatchEvent(new Event('touchstart')),
		release: () => anchor.dispatchEvent(new Event('touchend')),
		cancel: () => anchor.dispatchEvent(new Event('touchcancel')),
		showing: () => mode === 'directive' ? popup.mock.lastCall?.[1].showing : onShow.mock.lastCall?.[0],
		scrollSibling: () => sibling.dispatchEvent(new Event('scroll')),
		scrollTimeline,
		position,
		idleTimerCount,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	popup.mockClear();
});

afterEach(() => {
	cleanup?.();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

type TouchTooltip = Awaited<ReturnType<typeof mountTouchTooltip>>;

const closingEvents: readonly (readonly [string, (tooltip: TouchTooltip) => void])[] = [
	['a tap elsewhere', () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))],
	['window blur', () => window.dispatchEvent(new Event('blur'))],
	['visibility change to hidden', () => {
		vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
		document.dispatchEvent(new Event('visibilitychange'));
	}],
	['a timeline scroll beyond 32px', (tooltip) => tooltip.scrollTimeline(0, 40)],
];

describe.each(['directive', 'composable'] as const)('%s tooltip on touch', (mode) => {
	test('ignores scrolls of a container that does not hold the anchor', async () => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		tooltip.scrollSibling();
		vi.advanceTimersByTime(100);
		expect(tooltip.showing()?.value).toBe(true);

		tooltip.scrollSibling();
		vi.advanceTimersByTime(1000);
		expect(tooltip.showing()?.value).toBe(true);
	});

	test('opens and stays open while the timeline drifts within 32px', async () => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		tooltip.scrollTimeline(0, 20);
		vi.advanceTimersByTime(100);
		expect(tooltip.showing()?.value).toBe(true);

		tooltip.scrollTimeline(0, 12);
		tooltip.scrollTimeline(20, -12);
		vi.advanceTimersByTime(1000);
		expect(tooltip.showing()?.value).toBe(true);
	});

	test.each([
		['moves the anchor more than 32px', 300, 33],
		['pushes the anchor out of the viewport', 10, 31],
	])('cancels a pending tooltip when the timeline scroll %s', async (_, top, distance) => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.position.top = top;
		tooltip.press();
		tooltip.scrollTimeline(0, distance);
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()).toBeUndefined();
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test('closes a visible tooltip once the timeline scrolls more than 32px', async () => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		vi.advanceTimersByTime(100);
		tooltip.scrollTimeline(0, 32);
		expect(tooltip.showing()?.value).toBe(true);

		tooltip.scrollTimeline(0, 1);

		expect(tooltip.showing()?.value).toBe(false);
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test('a touchcancel within 32px keeps a pending tooltip opening', async () => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		tooltip.scrollTimeline(10, 10);
		tooltip.cancel();
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()?.value).toBe(true);
	});

	test.each(closingEvents)('a tooltip kept through touchcancel closes on %s', async (_, close) => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		vi.advanceTimersByTime(100);
		tooltip.scrollTimeline(0, 8);
		tooltip.cancel();
		vi.advanceTimersByTime(1000);
		expect(tooltip.showing()?.value).toBe(true);

		close(tooltip);
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()?.value).toBe(false);
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test('a touchcancel after the anchor moved more than 32px cancels the tooltip', async () => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		vi.advanceTimersByTime(100);
		// A pan can cancel the touch before its scroll event arrives.
		tooltip.position.top -= 33;
		tooltip.cancel();
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()?.value).toBe(false);
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test('lifting the finger still closes the tooltip', async () => {
		const tooltip = await mountTouchTooltip(mode);
		tooltip.press();
		vi.advanceTimersByTime(100);
		expect(tooltip.showing()?.value).toBe(true);

		tooltip.release();
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()?.value).toBe(false);
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});
});
