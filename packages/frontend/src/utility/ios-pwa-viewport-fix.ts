/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * iOS のスタンドアロン PWA で、画面回転後に描画がずれてタップ位置と一致しなくなる不具合への緩和策。
 * 回転が落ち着いた頃合いで、ずれていれば window のスクロール位置を 0 に戻し、同期レイアウトを一度強制する。
 * これで不具合が解消するかは WebKit の挙動次第で、単体テストでは確認できない。
 * Misskey の UI シェルは内側のコンテナで本文をスクロールするため、window を 0 に戻しても本文の位置は変わらない。
 */

// 回転アニメーションの完了タイミングは端末によってまちまちなので、複数回試みる
const SETTLE_DELAYS_MS = [150, 350] as const;

export function isIosStandalonePwa(): boolean {
	const nav: Navigator & { standalone?: boolean } = window.navigator;
	const isStandalone = window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true;
	if (!isStandalone) return false;
	return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-touch-callout', 'none');
}

function isEditableFocused(): boolean {
	const el = window.document.activeElement;
	if (!(el instanceof HTMLElement)) return false;
	return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

function normalizeViewport(): void {
	const viewportOffsetTop = window.visualViewport?.offsetTop ?? 0;
	if (window.scrollX !== 0 || window.scrollY !== 0 || viewportOffsetTop !== 0) {
		window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
	}

	// レイアウト値を読み出して、未反映の変更があれば同期的に再計算させる
	void window.document.documentElement.offsetHeight;
}

/**
 * iOS スタンドアロン PWA で画面回転後にビューポートを正規化する処理を登録する。
 * 対象外の環境では何もしない。戻り値で登録を解除できる。
 */
export function setupIosPwaViewportFix(): () => void {
	if (!isIosStandalonePwa()) return () => {};

	let rafId: number | null = null;
	const timeoutIds: number[] = [];
	let skippedForFocus = false;

	const cancelPending = () => {
		if (rafId != null) {
			window.cancelAnimationFrame(rafId);
			rafId = null;
		}
		for (const id of timeoutIds) window.clearTimeout(id);
		timeoutIds.length = 0;
	};

	const normalizeUnlessEditing = () => {
		// ソフトウェアキーボード表示中にスクロール位置を触るとキーボードや入力位置が乱れるので、フォーカスが外れるまで見送る
		skippedForFocus = isEditableFocused();
		if (!skippedForFocus) normalizeViewport();
	};

	const scheduleNormalize = () => {
		// orientationchange と screen.orientation の change が両方飛んでくることもあるので、前回分は捨てる
		cancelPending();

		rafId = window.requestAnimationFrame(() => {
			rafId = window.requestAnimationFrame(() => {
				rafId = null;
				normalizeUnlessEditing();
			});
		});

		for (const delay of SETTLE_DELAYS_MS) {
			timeoutIds.push(window.setTimeout(normalizeUnlessEditing, delay));
		}
	};

	const onFocusOut = () => {
		if (!skippedForFocus) return;
		skippedForFocus = false;
		scheduleNormalize();
	};

	// 古い iOS には screen.orientation が無い
	const screenOrientation: ScreenOrientation | undefined = window.screen.orientation;

	window.addEventListener('orientationchange', scheduleNormalize);
	screenOrientation?.addEventListener('change', scheduleNormalize);
	window.addEventListener('focusout', onFocusOut);

	return () => {
		cancelPending();
		window.removeEventListener('orientationchange', scheduleNormalize);
		screenOrientation?.removeEventListener('change', scheduleNormalize);
		window.removeEventListener('focusout', onFocusOut);
	};
}
