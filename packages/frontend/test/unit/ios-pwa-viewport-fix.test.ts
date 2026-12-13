/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { isIosStandalonePwa, setupIosPwaViewportFix } from '@/utility/ios-pwa-viewport-fix.js';

type Env = {
	standaloneMedia: boolean;
	navigatorStandalone?: boolean;
	webkitTouchCallout: boolean;
};

function fakeMediaQueryList(media: string, matches: boolean): MediaQueryList {
	return {
		media,
		matches,
		onchange: null,
		addListener: () => {},
		removeListener: () => {},
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
	};
}

function setEnv(env: Env) {
	vi.spyOn(window, 'matchMedia').mockImplementation((query: string) =>
		fakeMediaQueryList(query, query === '(display-mode: standalone)' && env.standaloneMedia));
	vi.stubGlobal('CSS', {
		supports: (prop: string, value?: string) => env.webkitTouchCallout && prop === '-webkit-touch-callout' && value === 'none',
	});
	if (env.navigatorStandalone != null) {
		Object.defineProperty(window.navigator, 'standalone', { value: env.navigatorStandalone, configurable: true });
	}
}

function setScroll(x: number, y: number, viewportOffsetTop = 0) {
	vi.spyOn(window, 'scrollX', 'get').mockReturnValue(x);
	vi.spyOn(window, 'scrollY', 'get').mockReturnValue(y);
	const viewport = { offsetTop: viewportOffsetTop, scale: 1, height: 600 };
	Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
	return viewport;
}

let dispose: (() => void) | null = null;
let scrollTo: MockInstance<typeof window.scrollTo>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
	scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
	const root = window.document.documentElement;
	vi.spyOn(window.document, 'scrollingElement', 'get').mockReturnValue(root);
	vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(600);
	vi.spyOn(root, 'scrollHeight', 'get').mockReturnValue(600);
});

afterEach(() => {
	dispose?.();
	dispose = null;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(window.navigator, 'standalone');
	Reflect.deleteProperty(window, 'visualViewport');
	Reflect.deleteProperty(window.screen, 'orientation');
	window.document.body.innerHTML = '';
});

function rotate() {
	window.dispatchEvent(new Event('orientationchange'));
}

function changeVisibility(state: DocumentVisibilityState) {
	vi.spyOn(window.document, 'visibilityState', 'get').mockReturnValue(state);
	window.document.dispatchEvent(new Event('visibilitychange'));
}

function pageShow(persisted: boolean) {
	// Happy DOM の PageTransitionEvent は persisted を保持しない。
	window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
}

describe('isIosStandalonePwa', () => {
	test('true for standalone display-mode on iOS WebKit', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		expect(isIosStandalonePwa()).toBe(true);
	});

	test('true for legacy navigator.standalone on iOS WebKit', () => {
		setEnv({ standaloneMedia: false, navigatorStandalone: true, webkitTouchCallout: true });
		expect(isIosStandalonePwa()).toBe(true);
	});

	test('false in a regular iOS Safari tab', () => {
		setEnv({ standaloneMedia: false, webkitTouchCallout: true });
		expect(isIosStandalonePwa()).toBe(false);
	});

	test('false for standalone PWAs on non-WebKit-iOS browsers', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: false });
		expect(isIosStandalonePwa()).toBe(false);
	});
});

describe('setupIosPwaViewportFix', () => {
	test('does nothing outside iOS standalone PWA', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: false });
		setScroll(0, 120);
		dispose = setupIosPwaViewportFix();

		changeVisibility('visible');
		pageShow(true);
		rotate();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('resets a shifted window scroll after rotation settles', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();

		rotate();
		expect(scrollTo).not.toHaveBeenCalled();

		vi.advanceTimersByTime(150);
		expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: 'instant' });
	});

	test('resets when only the visual viewport is offset', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 0, 47);
		dispose = setupIosPwaViewportFix();

		rotate();
		vi.advanceTimersByTime(400);

		expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: 'instant' });
	});

	test('also reacts to screen.orientation change events', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		const orientation = new EventTarget();
		Object.defineProperty(window.screen, 'orientation', { value: orientation, configurable: true });
		dispose = setupIosPwaViewportFix();

		orientation.dispatchEvent(new Event('change'));
		vi.advanceTimersByTime(400);

		expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: 'instant' });
	});

	test('leaves the scroll position alone when it is already aligned', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 0, 0);
		dispose = setupIosPwaViewportFix();

		rotate();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('checks for a late viewport offset after returning to the foreground', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		const viewport = setScroll(0, 0);
		dispose = setupIosPwaViewportFix();

		changeVisibility('hidden');
		changeVisibility('visible');
		vi.advanceTimersByTime(200);
		expect(scrollTo).not.toHaveBeenCalled();
		viewport.offsetTop = 40;
		vi.advanceTimersByTime(200);

		expect(scrollTo).toHaveBeenCalledOnce();
		expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: 'instant' });
	});

	test('checks a restored page but leaves initial page loading alone', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 40);
		dispose = setupIosPwaViewportFix();

		pageShow(false);
		vi.advanceTimersByTime(400);
		expect(scrollTo).not.toHaveBeenCalled();
		pageShow(true);
		vi.advanceTimersByTime(400);

		expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 0, behavior: 'instant' });
	});

	test('does not scroll while hidden or after disposing the resume listeners', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 40);
		dispose = setupIosPwaViewportFix();

		changeVisibility('visible');
		changeVisibility('hidden');
		pageShow(true);
		vi.advanceTimersByTime(400);
		expect(scrollTo).not.toHaveBeenCalled();
		dispose();
		dispose = null;
		changeVisibility('visible');
		pageShow(true);
		vi.advanceTimersByTime(400);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('preserves genuine document scroll on resume and rotation', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 40);
		vi.spyOn(window.document.documentElement, 'scrollHeight', 'get').mockReturnValue(900);
		dispose = setupIosPwaViewportFix();

		changeVisibility('visible');
		vi.advanceTimersByTime(400);
		rotate();
		vi.advanceTimersByTime(400);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('preserves visual viewport panning while zoomed', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		const viewport = setScroll(0, 0, 40);
		viewport.scale = 2;
		dispose = setupIosPwaViewportFix();

		changeVisibility('visible');
		vi.advanceTimersByTime(400);
		rotate();
		vi.advanceTimersByTime(400);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test.each(['input', 'textarea', 'select'])('skips while a %s is focused', (tag) => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		const el = window.document.createElement(tag);
		window.document.body.appendChild(el);
		el.focus();
		expect(window.document.activeElement).toBe(el);
		dispose = setupIosPwaViewportFix();

		rotate();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('skips while a contenteditable element is focused', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		const el = window.document.createElement('div');
		el.contentEditable = 'true';
		el.tabIndex = 0;
		window.document.body.appendChild(el);
		el.focus();
		expect(window.document.activeElement).toBe(el);
		dispose = setupIosPwaViewportFix();

		rotate();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	function focusNewInput(): HTMLInputElement {
		const el = window.document.createElement('input');
		window.document.body.appendChild(el);
		el.focus();
		expect(window.document.activeElement).toBe(el);
		return el;
	}

	test('waits for focusout and the full-height viewport after resuming during input', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		const viewport = setScroll(0, 0, 40);
		viewport.height = 350;
		dispose = setupIosPwaViewportFix();
		const input = focusNewInput();

		changeVisibility('visible');
		vi.advanceTimersByTime(400);
		expect(scrollTo).not.toHaveBeenCalled();
		input.blur();
		vi.advanceTimersByTime(200);
		expect(scrollTo).not.toHaveBeenCalled();
		viewport.height = 600;
		vi.advanceTimersByTime(200);

		expect(scrollTo).toHaveBeenCalledOnce();
	});

	test('normalizes once on focusout when the rotation happened while an input was focused', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();
		const input = focusNewInput();

		rotate();
		vi.advanceTimersByTime(1000);
		expect(scrollTo).not.toHaveBeenCalled();

		input.blur();
		vi.advanceTimersByTime(1000);
		// 再スケジュールされた 1 回分 (rAF 2 回後 + 150ms + 350ms)
		expect(scrollTo).toHaveBeenCalledTimes(3);

		focusNewInput().blur();
		vi.advanceTimersByTime(1000);
		expect(scrollTo).toHaveBeenCalledTimes(3);
	});

	test('keeps waiting while focus moves to another input', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();
		const first = focusNewInput();

		rotate();
		vi.advanceTimersByTime(1000);
		const second = focusNewInput();
		expect(first).not.toBe(second);
		vi.advanceTimersByTime(1000);
		expect(scrollTo).not.toHaveBeenCalled();

		second.blur();
		vi.advanceTimersByTime(1000);
		expect(scrollTo).toHaveBeenCalledTimes(3);
	});

	test('ignores focusout when no rotation was skipped', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();

		focusNewInput().blur();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('dispose also removes the focusout listener', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();
		const input = focusNewInput();

		rotate();
		vi.advanceTimersByTime(1000);
		dispose();
		dispose = null;
		input.blur();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});

	test('a rotation in quick succession cancels the earlier pending normalizations', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();

		rotate();
		// 最初の回転の rAF がまだ 1 フレームも進んでいないうちに次の回転が来る
		vi.advanceTimersByTime(5);
		expect(scrollTo).not.toHaveBeenCalled();
		rotate();

		vi.advanceTimersByTime(1000);
		// 2 回目の回転分 (rAF 2 回後 + 150ms + 350ms) の 3 回だけ。キャンセルされていなければ 6 回になる
		expect(scrollTo).toHaveBeenCalledTimes(3);
	});

	test('dispose removes the listeners and pending work', () => {
		setEnv({ standaloneMedia: true, webkitTouchCallout: true });
		setScroll(0, 59);
		dispose = setupIosPwaViewportFix();

		rotate();
		dispose();
		dispose = null;
		vi.advanceTimersByTime(1000);
		rotate();
		vi.advanceTimersByTime(1000);

		expect(scrollTo).not.toHaveBeenCalled();
	});
});
