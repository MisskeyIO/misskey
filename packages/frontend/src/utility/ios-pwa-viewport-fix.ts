/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * iOS のスタンドアロン PWA の描画のずれに対する緩和策。
 * 回転や画面への復帰後、スクロール範囲がない文書でビューポートがずれていれば window のスクロール位置を 0 に戻す。
 * これで不具合が解消するかは WebKit の挙動次第で、単体テストでは確認できない。
 * Misskey の UI シェルは内側のコンテナで本文をスクロールするため、window を 0 に戻しても本文の位置は変わらない。
 */

// 回転や復帰の直後はビューポートが変化するため、時間をおいて確認する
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
	const documentElement = window.document.documentElement;
	const viewport = window.visualViewport;
	const viewportOffsetTop = viewport?.offsetTop ?? 0;
	if (window.scrollX !== 0 || window.scrollY !== 0 || viewportOffsetTop !== 0) {
		// 拡大中やキーボードが閉じきっていない間は、表示領域がレイアウトより小さくなり得る。
		if (viewport && (viewport.scale !== 1 || Math.ceil(viewport.height) < documentElement.clientHeight)) return;

		const scrollingElement = window.document.scrollingElement;
		if (!scrollingElement || scrollingElement.scrollHeight > scrollingElement.clientHeight || scrollingElement.scrollWidth > scrollingElement.clientWidth) return;

		window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
	}

	// レイアウト値を読み出して、未反映の変更があれば同期的に再計算させる
	void documentElement.offsetHeight;
}

/**
 * iOS スタンドアロン PWA で画面回転・復帰後にビューポートを正規化する処理を登録する。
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
		if (window.document.visibilityState !== 'visible') return;
		// ソフトウェアキーボード表示中にスクロール位置を触るとキーボードや入力位置が乱れるので、フォーカスが外れるまで見送る
		skippedForFocus = isEditableFocused();
		if (!skippedForFocus) normalizeViewport();
	};

	const scheduleNormalize = () => {
		// 同じ回転・復帰で複数のイベントが届いた場合は、最後のイベントから待ち直す。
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

	const onVisibilityChange = () => {
		if (window.document.visibilityState === 'visible') scheduleNormalize();
		else cancelPending();
	};

	const onPageShow = (event: PageTransitionEvent) => {
		if (event.persisted && window.document.visibilityState === 'visible') scheduleNormalize();
	};

	// 古い iOS には screen.orientation が無い
	const screenOrientation: ScreenOrientation | undefined = window.screen.orientation;

	window.addEventListener('orientationchange', scheduleNormalize);
	screenOrientation?.addEventListener('change', scheduleNormalize);
	window.addEventListener('focusout', onFocusOut);
	window.document.addEventListener('visibilitychange', onVisibilityChange);
	window.addEventListener('pageshow', onPageShow);

	return () => {
		cancelPending();
		window.removeEventListener('orientationchange', scheduleNormalize);
		screenOrientation?.removeEventListener('change', scheduleNormalize);
		window.removeEventListener('focusout', onFocusOut);
		window.document.removeEventListener('visibilitychange', onVisibilityChange);
		window.removeEventListener('pageshow', onPageShow);
	};
}
