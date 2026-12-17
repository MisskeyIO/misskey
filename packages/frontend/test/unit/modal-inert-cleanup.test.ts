/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h, nextTick, toHandlers } from 'vue';
import MkModal from '@/components/MkModal.vue';
import MkWaitingDialog from '@/components/MkWaitingDialog.vue';
import { popups, waiting } from '@/os.js';

afterEach(cleanup);

function appendToBody(tag = 'div') {
	const el = document.createElement(tag);
	document.body.append(el);
	onTestFinished(() => el.remove());
	return el;
}

async function flush() {
	await nextTick();
	await nextTick();
}

describe('MkModal', () => {
	test('skips observing content removed before the first layout', async () => {
		const original = window.ResizeObserver;
		const observe = vi.fn();
		window.ResizeObserver = class extends original {
			observe = observe;
		};
		try {
			const { unmount } = render(MkModal, { props: { preferType: 'dialog' } });
			unmount();
			await flush();
			expect(observe).not.toHaveBeenCalled();
		} finally {
			window.ResizeObserver = original;
		}
	});

	test('releases the focus trap when unmounted before its closing transition ends', async () => {
		const page = appendToBody();
		const { unmount } = render(MkModal, {
			props: { preferType: 'dialog' },
			slots: { default: () => h('div', 'content') },
		});
		await flush();
		expect(page.inert).toBe(true);

		unmount();

		expect(page.inert).toBe(false);
	});

	test('restores the anchor pointer events when unmounted while open', async () => {
		const anchor = appendToBody('button');
		const { unmount } = render(MkModal, {
			props: { preferType: 'popup', anchorElement: anchor },
			slots: { default: () => h('div', 'content') },
		});
		await flush();
		expect(anchor.style.pointerEvents).toBe('none');

		unmount();

		expect(anchor.style.pointerEvents).toBe('');
	});

	test('restores the previous anchor when the anchor element changes', async () => {
		const first = appendToBody('button');
		const second = appendToBody('button');
		const { rerender } = render(MkModal, {
			props: { preferType: 'popup', anchorElement: first },
			slots: { default: () => h('div', 'content') },
		});
		await flush();

		await rerender({ preferType: 'popup', anchorElement: second });
		await flush();

		expect(first.style.pointerEvents).toBe('');
		expect(second.style.pointerEvents).toBe('none');
	});

	test('does not leave the page inert after reopening and unmounting', async () => {
		const page = appendToBody();
		const { rerender, unmount } = render(MkModal, {
			props: { preferType: 'dialog', manualShowing: true },
			slots: { default: () => h('div', 'content') },
		});
		await flush();
		await rerender({ preferType: 'dialog', manualShowing: false });
		await flush();
		expect(page.inert).toBe(false);
		await rerender({ preferType: 'dialog', manualShowing: true });
		await flush();
		expect(page.inert).toBe(true);

		unmount();

		expect(page.inert).toBe(false);
	});

	test('restores and re-applies the anchor lock as a controlled modal hides and reopens', async () => {
		const previouslyFocused = appendToBody('button');
		const anchor = appendToBody('button');
		anchor.style.pointerEvents = 'all';
		previouslyFocused.focus();
		const { rerender, unmount } = render(MkModal, {
			props: { preferType: 'popup', anchorElement: anchor, manualShowing: false },
			slots: { default: () => h('div', 'content') },
		});

		expect(anchor.style.pointerEvents).toBe('all');
		expect(document.activeElement).toBe(previouslyFocused);
		await rerender({ manualShowing: true });
		expect(anchor.style.pointerEvents).toBe('none');
		await rerender({ manualShowing: false });
		expect(anchor.style.pointerEvents).toBe('all');
		expect(document.activeElement).toBe(anchor);
		await rerender({ manualShowing: true });
		expect(anchor.style.pointerEvents).toBe('none');
		unmount();
		expect(anchor.style.pointerEvents).toBe('all');
	});

	test('keeps a shared anchor locked until both popups close', async () => {
		const anchor = appendToBody('button');
		const options = {
			props: { preferType: 'popup' as const, anchorElement: anchor },
			slots: { default: () => h('div', 'content') },
		};
		const first = render(MkModal, options);
		const second = render(MkModal, options);
		await flush();

		first.unmount();
		expect(anchor.style.pointerEvents).toBe('none');
		second.unmount();
		expect(anchor.style.pointerEvents).toBe('');
	});

	test('emits one background click for a tap with compatibility mouse events', async () => {
		const { emitted, getByTestId } = render(MkModal, {
			slots: { default: () => h('div', 'content') },
		});
		const backdrop = getByTestId('bg');

		await fireEvent.pointerDown(backdrop, { pointerType: 'touch' });
		await fireEvent.pointerUp(backdrop, { pointerType: 'touch' });
		await fireEvent.mouseDown(backdrop);
		await fireEvent.mouseUp(backdrop);
		await fireEvent.click(backdrop, { detail: 1 });

		expect(emitted('click')).toHaveLength(1);
	});

	test('dismisses the popup once when the backdrop is right-clicked', async () => {
		const { emitted, getByTestId } = render(MkModal, {
			props: { preferType: 'popup' },
			slots: { default: () => h('div', 'content') },
		});
		const backdrop = getByTestId('bg');
		await fireEvent.pointerDown(backdrop, { button: 2, pointerType: 'mouse' });
		await fireEvent.mouseDown(backdrop, { button: 2 });
		await fireEvent.contextMenu(backdrop, { button: 2 });
		await fireEvent.pointerUp(backdrop, { button: 2, pointerType: 'mouse' });
		await fireEvent.mouseUp(backdrop, { button: 2 });
		expect(emitted('click')).toHaveLength(1);
	});

	test('keeps the modal open after dragging from its panel and accepts the next background tap', async () => {
		const { emitted, getByTestId } = render(MkModal, {
			slots: { default: () => h('div', { 'data-testid': 'panel' }, 'content') },
		});
		const panel = getByTestId('panel');
		const content = panel.parentElement!;

		await fireEvent.pointerDown(panel, { pointerType: 'mouse' });
		await fireEvent.pointerUp(content, { pointerType: 'mouse' });
		await fireEvent.click(content, { detail: 1 });
		expect(emitted('click')).toBeUndefined();

		await fireEvent.pointerDown(content, { pointerType: 'touch' });
		await fireEvent.pointerUp(content, { pointerType: 'touch' });
		await fireEvent.click(content, { detail: 1 });
		expect(emitted('click')).toHaveLength(1);
	});
});

describe('MkModal upward popup positioning', () => {
	const ANCHOR_TOP = 700;
	const ANCHOR_SIZE = 40;
	const POPUP_HEIGHT = 200;
	const MARGIN = 16;

	afterEach(() => {
		vi.restoreAllMocks();
		window.scrollTo(0, 0);
	});

	function stubSafeAreaTop(safeAreaTop: number) {
		// happy-dom does not apply the component's stylesheet, so provide the value MkModal reads from its root.
		const original = window.getComputedStyle.bind(window);
		vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
			const style = original(el, pseudo);
			if (el.querySelector(':scope > [data-testid="bg"]') == null) return style;
			return new Proxy(style, {
				get: (target, key) => key === 'scrollPaddingTop' ? `${safeAreaTop}px` : Reflect.get(target, key),
			});
		});
	}

	test.each([
		{ safeAreaTop: 0, position: 'fixed', scrollY: 0 },
		{ safeAreaTop: 47, position: 'fixed', scrollY: 0 },
		{ safeAreaTop: 62, position: 'fixed', scrollY: 0 },
		{ safeAreaTop: 0, position: 'static', scrollY: 1000 },
		{ safeAreaTop: 47, position: 'static', scrollY: 1000 },
		{ safeAreaTop: 62, position: 'static', scrollY: 1000 },
	])('ends at the anchor top (safeAreaTop: $safeAreaTop, position: $position)', async ({ safeAreaTop, position, scrollY }) => {
		stubSafeAreaTop(safeAreaTop);
		vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(POPUP_HEIGHT);
		window.scrollTo(0, scrollY);

		const container = appendToBody();
		container.style.position = position;
		const anchor = document.createElement('button');
		container.append(anchor);
		anchor.getBoundingClientRect = () => new DOMRect(100, ANCHOR_TOP, ANCHOR_SIZE, ANCHOR_SIZE);
		Object.defineProperty(anchor, 'offsetWidth', { value: ANCHOR_SIZE });
		Object.defineProperty(anchor, 'offsetHeight', { value: ANCHOR_SIZE });

		const { getByTestId } = render(MkModal, {
			props: { preferType: 'popup', anchorElement: anchor },
			slots: { default: ({ maxHeight }: { maxHeight?: number }) => h('div', { 'data-testid': 'popup', 'data-max-height': maxHeight }) },
		});
		await flush();

		const popup = getByTestId('popup');
		expect(popup.getAttribute('data-max-height')).toBe(String(ANCHOR_TOP - MARGIN - safeAreaTop));
		expect(parseFloat(popup.parentElement!.style.top) + POPUP_HEIGHT).toBe(scrollY + ANCHOR_TOP);
	});
});

describe('MkWaitingDialog', () => {
	test('closes when it is mounted after waiting has already finished', async () => {
		const { emitted } = render(MkWaitingDialog, {
			props: { success: false, showing: false },
		});
		await flush();

		expect(emitted('done')).toHaveLength(1);
	});

	test('reports closed exactly once when unmounted before the transition ends', async () => {
		const { emitted, unmount } = render(MkWaitingDialog, {
			props: { success: false, showing: true },
		});
		await flush();

		unmount();

		expect(emitted('closed')).toHaveLength(1);
	});
});

describe('os.waiting', () => {
	const PopupHost = defineComponent({
		// Mirrors how ui/_common_/common.vue renders os.popups (v-bind="popup.props" v-on="popup.events").
		setup: () => () => popups.value.map(p => h(p.component, { ...p.props, ...toHandlers(p.events), key: p.id })),
	});

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(async () => {
		await vi.runAllTimersAsync();
		vi.useRealTimers();
		document.body.removeAttribute('inert');
	});

	test('makes the page interactive again when done is called synchronously', async () => {
		render(PopupHost);

		const done = waiting();
		expect(document.body.hasAttribute('inert')).toBe(true);
		done();
		await vi.advanceTimersByTimeAsync(500);

		expect(document.body.hasAttribute('inert')).toBe(false);
		expect(popups.value).toHaveLength(0);
	});

	test('makes the page interactive as soon as the closing transition ends', async () => {
		// Vue Test Utils stubs <Transition> by default, which would never emit MkModal's closed event.
		render(PopupHost, { global: { stubs: { transition: false } } });

		const done = waiting();
		await flush();
		done();
		// Long enough for the transition to end, well short of the 500ms fallback.
		await vi.advanceTimersByTimeAsync(100);

		expect(document.body.hasAttribute('inert')).toBe(false);
		expect(popups.value).toHaveLength(0);
	});

	test('makes the page interactive again even if the dialog never reports closed', async () => {
		// No popup host is mounted, so the dialog's closing transition never runs.
		const done = waiting();
		done();
		await vi.advanceTimersByTimeAsync(499);
		expect(document.body.hasAttribute('inert')).toBe(true);

		await vi.advanceTimersByTimeAsync(1);

		expect(document.body.hasAttribute('inert')).toBe(false);
		await flush();
		expect(popups.value).toHaveLength(0);
	});

	test('keeps the page inert until every overlapping waiting dialog is done', async () => {
		render(PopupHost);

		const doneFirst = waiting();
		const doneSecond = waiting();
		doneFirst();
		await vi.advanceTimersByTimeAsync(500);
		expect(document.body.hasAttribute('inert')).toBe(true);

		doneSecond();
		await vi.advanceTimersByTimeAsync(500);

		expect(document.body.hasAttribute('inert')).toBe(false);
	});

	test('keeps the success indicator visible before making the page interactive again', async () => {
		render(PopupHost);

		const done = waiting();
		done({ success: true });
		await vi.advanceTimersByTimeAsync(999);
		expect(document.body.hasAttribute('inert')).toBe(true);

		await vi.advanceTimersByTimeAsync(501);

		expect(document.body.hasAttribute('inert')).toBe(false);
	});

	test('ignores repeated done calls', async () => {
		render(PopupHost);

		const doneFirst = waiting();
		const doneSecond = waiting();
		doneFirst();
		doneFirst();
		await vi.advanceTimersByTimeAsync(500);

		expect(document.body.hasAttribute('inert')).toBe(true);
		doneSecond();
		await vi.advanceTimersByTimeAsync(500);
		expect(document.body.hasAttribute('inert')).toBe(false);
	});
});
