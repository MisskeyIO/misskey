/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h, ref } from 'vue';
import { parse } from 'vue/compiler-sfc';
import { compileString } from 'sass-embedded';
import type { Content } from '@/components/MkLightbox.item.vue';
import MkLightbox from '@/components/MkLightbox.vue';
import MkLightboxItem from '@/components/MkLightbox.item.vue';
import lightboxItem from '@/components/MkLightbox.item.vue?raw';
import { canRevealFile } from '@/utility/sensitive-file.js';

const state = vi.hoisted(() => ({
	preferences: {
		animation: false,
		useNativeUiForVideoAudioPlayer: false,
		highlightSensitiveMedia: false,
		nsfw: 'respect',
		dataSaver: { media: false },
		confirmWhenRevealingSensitiveMedia: true,
	},
}));

vi.mock('@/preferences.js', () => ({ prefer: { s: state.preferences } }));
vi.mock('@/utility/sensitive-file.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('@/utility/sensitive-file.js')>();
	return { ...original, canRevealFile: vi.fn(original.canRevealFile) };
});
vi.mock('@/os.js', () => ({ claimZIndex: () => 1000, popupMenu: vi.fn() }));
vi.mock('@/utility/get-file-menu.js', () => ({ getFileMenu: () => [] }));
vi.mock('@/components/MkVideoControl.vue', async () => {
	const { defineComponent } = await import('vue');
	return { default: defineComponent({ name: 'MkVideoControl', expose: ['isPlaying', 'isActuallyPlaying'], setup: () => ({ isPlaying: false, isActuallyPlaying: false }), render: () => null }) };
});

const safeAreaTop = 'var(--MI-safeAreaTop, env(safe-area-inset-top, 0px))';

const videoContent: Content = {
	id: 'video',
	type: 'video',
	url: 'https://example.test/sample.mp4',
	thumbnailUrl: null,
	width: 1920,
	height: 1080,
	filename: 'sample.mp4',
};

const imageContent = (id: string): Content => ({
	id,
	type: 'image',
	url: `https://example.test/${id}.png`,
	thumbnailUrl: null,
	width: 100,
	height: 100,
	filename: `${id}.png`,
});

const global = {
	stubs: { MkCondensedLine: true, MkLoading: true, MkBlurhash: true },
	directives: { hotkey: {} },
};

function itemStyleRules() {
	const { descriptor } = parse(lightboxItem);
	const stylesheet = new CSSStyleSheet();
	stylesheet.replaceSync(compileString(descriptor.styles[0].content).css);
	return Array.from(stylesheet.cssRules).filter(rule => rule instanceof CSSStyleRule);
}

function collectUnhandledRejections() {
	const reasons: unknown[] = [];
	const listener = (reason: unknown) => { reasons.push(reason); };
	process.on('unhandledRejection', listener);
	return {
		reasons,
		dispose: () => process.off('unhandledRejection', listener),
	};
}

async function flushRejections() {
	// unhandledRejectionはマイクロタスクの後に判定されるので、マクロタスクを2回挟む
	await new Promise(resolve => setTimeout(resolve, 0));
	await new Promise(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
	state.preferences.animation = false;
	state.preferences.useNativeUiForVideoAudioPlayer = false;
	state.preferences.nsfw = 'respect';
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	window.location.hash = '';
	window.document.documentElement.style.removeProperty('--MI-safeAreaTop');
});

test('全画面の動画にはビューアー内の中央寄せ用の移動を適用しない', () => {
	const videoRules = itemStyleRules().filter(rule => rule.selectorText.split(',').some(selector => selector.trim().startsWith('.video')));
	expect(videoRules.length).toBeGreaterThan(0);
	for (const rule of videoRules) {
		expect(['', 'none']).toContain(rule.style.getPropertyValue('translate'));
		expect(['', 'none']).toContain(rule.style.getPropertyValue('transform'));
	}
});

test('動画は移動を使わず.contentと同じinsetとmarginで中央寄せする', () => {
	const videoRule = itemStyleRules().find(rule => rule.selectorText === '.video');
	expect(videoRule?.style.getPropertyValue('position')).toBe('absolute');
	expect(videoRule?.style.getPropertyValue('inset')).toBe('0');
	expect(videoRule?.style.getPropertyValue('margin')).toBe('auto');
});

test('上部コントロールバーはステータスバー等のセーフエリアの下に置く', () => {
	const rules = itemStyleRules();
	const header = rules.find(rule => rule.selectorText === '.header');
	const title = rules.find(rule => rule.selectorText === '.title');
	expect(header?.style.getPropertyValue('height')).toContain(safeAreaTop);
	// 非表示時はセーフエリア分も含めて画面外に出す
	expect(header?.style.getPropertyValue('top')).toContain(safeAreaTop);
	expect(title?.style.getPropertyValue('padding-top')).toBe(safeAreaTop);
});

test('ライトボックスの動画はCORSモードで読み込まない', () => {
	const result = render(MkLightboxItem, { props: { content: videoContent, activated: true }, global });
	const video = result.container.querySelector('video');
	expect(video).not.toBeNull();
	expect(video?.hasAttribute('crossorigin')).toBe(false);
});

test('動画のplay()が拒否されても未処理のrejectionにしない', async () => {
	// vi.fnは戻り値のPromiseを自前で購読して処理済みにしてしまうため、素の関数で差し替える
	const originalPlay = HTMLMediaElement.prototype.play;
	let playCount = 0;
	HTMLMediaElement.prototype.play = function () {
		playCount++;
		return Promise.reject(new DOMException('Failed to load because no supported source was found.', 'NotSupportedError'));
	};
	const rejections = collectUnhandledRejections();
	try {
		const item = ref<InstanceType<typeof MkLightboxItem>>();
		const result = render(defineComponent({
			setup: () => () => h(MkLightboxItem, { ref: item, content: videoContent, activated: true }),
		}), { global });
		const video = result.container.querySelector('video');
		if (video == null || item.value == null) throw new Error('lightbox item not rendered');

		// 表示時の自動再生
		item.value.onActive();
		// 動画クリックでの再生
		await fireEvent.click(video);
		await flushRejections();

		expect(playCount).toBe(2);
		expect(rejections.reasons).toEqual([]);
	} finally {
		rejections.dispose();
		HTMLMediaElement.prototype.play = originalPlay;
	}
});

test('動画の読み込みに失敗したらローディング表示をやめてエラーを表示する', async () => {
	const result = render(MkLightboxItem, { props: { content: videoContent, activated: true }, global });
	const video = result.container.querySelector('video');
	if (video == null) throw new Error('video element not found');

	expect(result.container.querySelector('mk-loading-stub')).not.toBeNull();
	expect(result.queryByTestId('lightbox-video-error')).toBeNull();

	await fireEvent(video, new Event('error'));

	expect(result.container.querySelector('mk-loading-stub')).toBeNull();
	expect(result.getByTestId('lightbox-video-error')).not.toBeNull();
});

test('拡大していない動画にはtransformを付けず、拡大中だけ付ける', async () => {
	const result = render(MkLightboxItem, { props: { content: videoContent, activated: true }, global });
	const transformed = () => result.container.querySelector<HTMLElement>('[style*="transform"]');

	expect(transformed()).toBeNull();

	const video = result.container.querySelector('video');
	const main = video?.closest<HTMLElement>('[class]')?.parentElement?.closest<HTMLElement>('[class]');
	if (main == null) throw new Error('main element not found');
	await fireEvent.wheel(main, { deltaY: -100, clientX: 100, clientY: 100 });

	expect(transformed()?.style.transform).toMatch(/scale\(1\.1\)/);

	await fireEvent.wheel(main, { deltaY: 100, clientX: 100, clientY: 100 });
	await fireEvent.wheel(main, { deltaY: 100, clientX: 100, clientY: 100 });

	expect(transformed()).toBeNull();
});

test('最初のメディアを静止表示している間はスライド用の移動を付けない', () => {
	const result = render(MkLightbox, { props: { contents: [imageContent('a'), imageContent('b')], defaultIndex: 0 }, global });
	expect(result.container.querySelector('[style*="translate"]')).toBeNull();
});

test('2枚目以降を表示している間はスライド用の移動を付ける', () => {
	const result = render(MkLightbox, { props: { contents: [imageContent('a'), imageContent('b')], defaultIndex: 1 }, global });
	const items = result.container.querySelector<HTMLElement>('[style*="translate"]');
	expect(items?.style.translate).toBe(`${-window.innerWidth}px 0`);
});

test('非表示からの再表示経路でもplay()の拒否を未処理のrejectionにしない', async () => {
	state.preferences.nsfw = 'force';
	const originalPlay = HTMLMediaElement.prototype.play;
	let playCount = 0;
	HTMLMediaElement.prototype.play = function () {
		playCount++;
		return Promise.reject(new DOMException('Failed to load because no supported source was found.', 'NotSupportedError'));
	};
	// 表示の確認待ちの間に、別経路で<video>が描画された状態を作る (この場合だけonHiddenClickがplay()する)
	let allow!: (ok: boolean) => void;
	vi.mocked(canRevealFile).mockImplementationOnce(() => new Promise<boolean>(resolve => { allow = resolve; }));
	const rejections = collectUnhandledRejections();
	try {
		const hidden: Content = { ...videoContent, file: { isSensitive: false, blurhash: null } as unknown as Content['file'] };
		const result = render(MkLightboxItem, { props: { content: hidden, activated: true }, global });
		const overlay = result.container.querySelector('[data-gallery-click-action="hidden"]');
		if (overlay == null) throw new Error('hidden overlay not rendered');

		await fireEvent.click(overlay);
		await result.rerender({ content: videoContent });
		expect(result.container.querySelector('video')).not.toBeNull();
		expect(playCount).toBe(0);

		allow(true);
		await flushRejections();

		expect(playCount).toBe(1);
		expect(rejections.reasons).toEqual([]);
	} finally {
		rejections.dispose();
		HTMLMediaElement.prototype.play = originalPlay;
	}
});

test('上部の帯は空き部分の操作を下へ通し、タイトルバーだけが受け取る', () => {
	const rules = itemStyleRules();
	const header = rules.find(rule => rule.selectorText === '.header');
	const title = rules.find(rule => rule.selectorText === '.title');
	expect(header?.style.getPropertyValue('pointer-events')).toBe('none');
	expect(title?.style.getPropertyValue('pointer-events')).toBe('auto');
});

test('コンテンツの上余白のCSSにもセーフエリア分を足す', () => {
	const { descriptor } = parse(lightboxItem);
	const css = compileString(descriptor.styles[0].content).css;
	const transformer = /\.transformer \{[^}]*\}/.exec(css)?.[0];
	expect(transformer).toContain(`padding: calc(v-bind("padding.top + 'px'") + ${safeAreaTop}) `);
});

test.each([0, 47])('描画矩形はセーフエリア %ipx の分だけ上を空けて計算する', (inset) => {
	window.document.documentElement.style.setProperty('--MI-safeAreaTop', `${inset}px`);
	state.preferences.animation = true;
	const sourceElement = window.document.createElement('img');
	sourceElement.getBoundingClientRect = () => new DOMRect(0, 0, 10, 100);

	const tall: Content = { ...imageContent('tall'), width: 100, height: 1000, sourceElement };
	const result = render(MkLightboxItem, { props: { content: tall, activated: true }, global });

	// PCの余白は上40px・下30px。縦長なので高さがちょうど表示領域に収まる
	const height = window.innerHeight - 40 - inset - 30;
	const scale = 100 / height;
	const style = result.container.querySelector<HTMLElement>('[style*="transform"]')?.style.transform;
	const [, x, y, s] = /translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(style ?? '') ?? [];
	expect(Number(s)).toBeCloseTo(scale);
	// 元の要素(上端0)に重ねる移動量 = -(描画矩形の上端 * scale)
	expect(Number(y)).toBeCloseTo(-(40 + inset) * scale);
	expect(Number(x)).toBeCloseTo((10 - height / 10 * scale) / 2 - (window.innerWidth - height / 10) / 2 * scale);
});
