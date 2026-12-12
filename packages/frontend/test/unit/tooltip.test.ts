/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, h, nextTick, ref, useTemplateRef, withDirectives } from 'vue';
import type { Ref } from 'vue';
import { tooltipDirective } from '@/directives/tooltip.js';
import { useTooltip } from '@/composables/use-tooltip.js';

const popup = vi.hoisted(() => vi.fn((_component: unknown, _props: { showing: Ref<boolean> }) => ({ dispose: vi.fn() })));

vi.mock('@/os.js', () => ({ popup, alert: vi.fn() }));
vi.mock('@/utility/touch.js', () => ({ isTouchUsing: false }));

let cleanup: (() => void) | undefined;

async function mountTooltip(mode: 'directive' | 'composable', noDelay = false) {
	const host = document.createElement('div');
	document.body.append(host);
	const onShow = vi.fn<(showing: Ref<boolean>) => void>();
	const renderAnchor = ref(true);
	const app = createApp({
		setup() {
			if (mode === 'composable') useTooltip(useTemplateRef<HTMLElement>('anchor'), onShow, 100);
			return () => {
				if (!renderAnchor.value) return null;
				const anchor = h('button', { ref: 'anchor' }, 'Anchor');
				return mode === 'directive' ? withDirectives(anchor, [[tooltipDirective, 'Tooltip', undefined, { noDelay }]]) : anchor;
			};
		},
	});
	app.mount(host);

	const unmount = () => {
		app.unmount();
		host.remove();
		cleanup = undefined;
	};
	cleanup = unmount;
	await nextTick();
	const idleTimerCount = vi.getTimerCount();
	const anchor = host.querySelector('button');
	if (anchor == null) throw new Error('Tooltip anchor did not mount');
	const matches = vi.spyOn(anchor, 'matches').mockReturnValue(true);
	const enter = () => anchor.dispatchEvent(new MouseEvent(mode === 'directive' ? 'mouseenter' : 'mouseover', { clientX: 0 }));
	const showing = () => mode === 'directive' ? popup.mock.lastCall?.[1].showing : onShow.mock.lastCall?.[0];
	return { anchor, enter, matches, renderAnchor, showing, unmount, idleTimerCount };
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

const outsideEvents = [
	['window blur', () => window.dispatchEvent(new Event('blur'))],
	['document mouseleave', () => document.documentElement.dispatchEvent(new MouseEvent('mouseleave'))],
	['mouseout without a related target', () => document.body.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))],
	['visibility change to hidden', () => {
		vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
		document.dispatchEvent(new Event('visibilitychange'));
	}],
	['nested scroll', () => document.body.dispatchEvent(new Event('scroll'))],
	['pointerdown outside the anchor', () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))],
	['pointer returning over another element', () => document.body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))],
] as const;

describe.each(['directive', 'composable'] as const)('%s tooltip', (mode) => {
	test.each(outsideEvents)('cancels a pending tooltip on %s', async (_, dismiss) => {
		const tooltip = await mountTooltip(mode);
		tooltip.enter();

		dismiss();
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()).toBeUndefined();
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test.each(outsideEvents)('closes a visible tooltip on %s without an anchor mouseleave', async (_, dismiss) => {
		const tooltip = await mountTooltip(mode);
		tooltip.enter();
		vi.advanceTimersByTime(100);
		expect(tooltip.showing()?.value).toBe(true);

		dismiss();
		vi.advanceTimersByTime(100);

		expect(tooltip.showing()?.value).toBe(false);
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test.each(['hover lost', 'anchor detached'] as const)('checks the anchor before opening when %s', async (reason) => {
		const tooltip = await mountTooltip(mode);
		tooltip.enter();
		if (reason === 'hover lost') tooltip.matches.mockReturnValue(false);
		else tooltip.anchor.remove();

		vi.advanceTimersByTime(100);

		expect(tooltip.showing()).toBeUndefined();
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test('rechecks hover while open when no dismissal event arrives', async () => {
		const tooltip = await mountTooltip(mode);
		tooltip.enter();
		vi.advanceTimersByTime(100);
		expect(tooltip.showing()?.value).toBe(true);

		tooltip.matches.mockReturnValue(false);
		vi.advanceTimersByTime(1000);

		expect(tooltip.showing()?.value).toBe(false);
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});

	test('keeps a hover tooltip open when a container without the anchor scrolls', async () => {
		const tooltip = await mountTooltip(mode);
		const sibling = document.createElement('div');
		document.body.append(sibling);
		tooltip.enter();
		sibling.dispatchEvent(new Event('scroll'));
		vi.advanceTimersByTime(100);
		expect(tooltip.showing()?.value).toBe(true);

		sibling.dispatchEvent(new Event('scroll'));
		expect(tooltip.showing()?.value).toBe(true);
		sibling.remove();
	});

	test('only registers global listeners while active and aborts them on close and unmount', async () => {
		const windowListeners = vi.spyOn(window, 'addEventListener');
		const documentListeners = vi.spyOn(document, 'addEventListener');
		const rootListeners = vi.spyOn(document.documentElement, 'addEventListener');
		const tooltip = await mountTooltip(mode);

		const listeners = () => [
			...windowListeners.mock.calls.filter(([type]) => ['blur', 'scroll', 'pointerdown', 'mouseout', 'pointermove'].includes(type)),
			...documentListeners.mock.calls.filter(([type]) => type === 'visibilitychange'),
			...rootListeners.mock.calls.filter(([type]) => type === 'mouseleave'),
		];
		expect(listeners()).toHaveLength(0);
		tooltip.enter();
		tooltip.enter();
		const firstSession = listeners();
		expect(firstSession).toHaveLength(7);
		for (const [, , options] of firstSession) {
			expect((options as AddEventListenerOptions).signal?.aborted).toBe(false);
		}
		vi.advanceTimersByTime(100);
		window.dispatchEvent(new Event('blur'));
		for (const [, , options] of firstSession) {
			expect((options as AddEventListenerOptions).signal?.aborted).toBe(true);
		}

		const hidden = vi.spyOn(document, 'hidden', 'get');
		document.dispatchEvent(new Event('visibilitychange'));
		expect(hidden).not.toHaveBeenCalled();

		tooltip.enter();
		const secondSession = listeners().slice(firstSession.length);
		expect(secondSession).toHaveLength(firstSession.length);
		tooltip.unmount();
		for (const [, , options] of secondSession) {
			expect((options as AddEventListenerOptions).signal?.aborted).toBe(true);
		}
		expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
	});
});

test('an immediate directive tooltip opens at x=0 and closes on viewport mouseleave', async () => {
	const tooltip = await mountTooltip('directive', true);
	tooltip.enter();
	expect(tooltip.showing()?.value).toBe(true);

	document.documentElement.dispatchEvent(new MouseEvent('mouseleave'));

	expect(tooltip.showing()?.value).toBe(false);
});

test('a delayed directive tooltip stays open when the pointer returns during the hide delay', async () => {
	const tooltip = await mountTooltip('directive');
	tooltip.enter();
	vi.advanceTimersByTime(100);
	tooltip.anchor.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: document.body }));
	vi.advanceTimersByTime(50);
	expect(tooltip.showing()?.value).toBe(true);

	tooltip.enter();
	vi.advanceTimersByTime(100);
	expect(tooltip.showing()?.value).toBe(true);
	expect(popup).toHaveBeenCalledTimes(1);

	tooltip.anchor.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: document.body }));
	vi.advanceTimersByTime(100);
	expect(tooltip.showing()?.value).toBe(false);
	expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
});

test('the composable cleans up when its template ref disappears', async () => {
	const tooltip = await mountTooltip('composable');
	tooltip.enter();
	vi.advanceTimersByTime(100);
	expect(tooltip.showing()?.value).toBe(true);

	tooltip.renderAnchor.value = false;
	await nextTick();

	expect(tooltip.showing()?.value).toBe(false);
	expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
});

test('the composable supports touch without hover and cancels on touchcancel once the anchor scrolled away', async () => {
	const tooltip = await mountTooltip('composable');
	tooltip.matches.mockReturnValue(false);
	const rect = vi.spyOn(tooltip.anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 300, 40, 20));
	tooltip.anchor.dispatchEvent(new Event('touchstart'));
	vi.advanceTimersByTime(100);
	expect(tooltip.showing()?.value).toBe(true);

	rect.mockReturnValue(new DOMRect(100, 200, 40, 20));
	tooltip.anchor.dispatchEvent(new Event('touchcancel'));
	tooltip.enter();
	vi.advanceTimersByTime(100);

	expect(tooltip.showing()?.value).toBe(false);
	expect(vi.getTimerCount()).toBe(tooltip.idleTimerCount);
});
