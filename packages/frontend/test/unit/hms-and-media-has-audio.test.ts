/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, h, nextTick, shallowRef } from 'vue';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import type * as Misskey from 'misskey-js';
import { hms } from '@/filters/hms.js';
import hasAudio from '@/utility/media-has-audio.js';
import { DI } from '@/di.js';
import MkVideoControl from '@/components/MkVideoControl.vue';
import MkMediaVideo from '@/components/MkMediaVideo.vue';
import MkMediaAudio from '@/components/MkMediaAudio.vue';
import { hotkeyDirective } from '@/directives/hotkey.js';

const SAMPLE_URL = 'https://example.test/sample.mp4';

function createVideo(): HTMLVideoElement {
	const video = document.createElement('video');
	video.src = SAMPLE_URL;
	return video;
}

function flush() {
	return new Promise<void>(resolve => setTimeout(resolve, 0));
}

const originalPlay = HTMLMediaElement.prototype.play;

// vi.spyOn は戻り値の Promise に then を付けて rejection を処理済みにしてしまうため、
// 未処理 rejection を検出できるよう素の関数で差し替える
function stubPlay(impl: (media: HTMLMediaElement) => Promise<void>) {
	const calls: HTMLMediaElement[] = [];
	HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
		calls.push(this);
		return impl(this);
	};
	return calls;
}

function notSupported() {
	return Promise.reject(new DOMException('Failed to load because no supported source was found.', 'NotSupportedError'));
}

function pending() {
	return new Promise<void>(() => {});
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
	unhandled.push(reason);
};

beforeEach(() => {
	unhandled.length = 0;
	process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
	process.off('unhandledRejection', onUnhandled);
	HTMLMediaElement.prototype.play = originalPlay;
	vi.restoreAllMocks();
});

describe('hms', () => {
	test.each([NaN, Infinity, -Infinity, -1000])('非有限値・負値 %s は 00:00 になる', (ms) => {
		expect(hms(ms)).toBe('00:00');
	});

	test('通常の値は従来どおり整形される', () => {
		expect(hms(0)).toBe('00:00');
		expect(hms(65000)).toBe('01:05');
		expect(hms(3661000)).toBe('01:01:01');
	});
});

describe('hasAudio', () => {
	function expectReleased(clone: HTMLMediaElement, spies: { pause: ReturnType<typeof vi.spyOn>; load: ReturnType<typeof vi.spyOn> }) {
		expect(clone.hasAttribute('src')).toBe(false);
		expect(spies.pause.mock.contexts).toContain(clone);
		expect(spies.load.mock.contexts).toContain(clone);
	}

	function spyRelease() {
		return {
			pause: vi.spyOn(HTMLMediaElement.prototype, 'pause'),
			load: vi.spyOn(HTMLMediaElement.prototype, 'load'),
		};
	}

	test('play() が NotSupportedError で reject しても未処理 rejection にならず null を返し、複製を解放する', async () => {
		const clones = stubPlay(notSupported);
		const spies = spyRelease();
		const video = createVideo();

		await expect(hasAudio(video)).resolves.toBeNull();
		await flush();

		expect(unhandled).toEqual([]);
		expect(clones).toHaveLength(1);
		expect(clones[0]).not.toBe(video);
		expect(clones[0].muted).toBe(true);
		expectReleased(clones[0], spies);
		expect(video.getAttribute('src')).toBe(SAMPLE_URL);
		expect(video.muted).toBe(false);
	});

	test('複製で error イベントが発生したら null を返し、複製を解放する', async () => {
		const clones = stubPlay(pending);
		const spies = spyRelease();

		const result = hasAudio(createVideo());
		await flush();
		expect(clones).toHaveLength(1);
		clones[0].dispatchEvent(new Event('error'));

		await expect(result).resolves.toBeNull();
		expectReleased(clones[0], spies);
	});

	test('AbortSignal で中断されたら null を返し、複製を解放する', async () => {
		const clones = stubPlay(pending);
		const spies = spyRelease();
		const controller = new AbortController();

		const result = hasAudio(createVideo(), controller.signal);
		await flush();
		controller.abort();

		await expect(result).resolves.toBeNull();
		expectReleased(clones[0], spies);
	});

	test('中断済みの AbortSignal では複製も再生もせず null を返す', async () => {
		const clones = stubPlay(() => Promise.resolve());
		const controller = new AbortController();
		controller.abort();

		await expect(hasAudio(createVideo(), controller.signal)).resolves.toBeNull();
		expect(clones).toHaveLength(0);
	});

	test.each([
		[true, 1024],
		[false, 0],
	])('playing イベントで音声の有無 (%s) を判定し、複製を解放する', async (expected, decodedBytes) => {
		const clones = stubPlay(() => Promise.resolve());
		const spies = spyRelease();

		const result = hasAudio(createVideo());
		await flush();
		Object.defineProperty(clones[0], 'webkitAudioDecodedByteCount', { value: decodedBytes });
		clones[0].dispatchEvent(new Event('playing'));

		await expect(result).resolves.toBe(expected);
		expectReleased(clones[0], spies);
	});
});

describe('MkVideoControl', () => {
	let unmount: (() => void) | undefined;

	afterEach(() => {
		unmount?.();
		unmount = undefined;
	});

	function mountControl(video: HTMLVideoElement) {
		const container = document.createElement('div');
		const app = createApp({ render: () => h(MkVideoControl) });
		app.provide(DI.mkLightboxItemVideoEl, shallowRef(video));
		app.mount(container);
		unmount = () => app.unmount();
		return container;
	}

	function timeText(container: HTMLElement) {
		const el = Array.from(container.querySelectorAll('div')).find(d => d.childElementCount === 0 && d.textContent.includes(' / '));
		return el?.textContent;
	}

	test('duration が NaN でも NaN:NaN:NaN を表示せず、durationchange で有限値に更新される', async () => {
		stubPlay(pending);
		const video = createVideo();
		let duration = NaN;
		Object.defineProperty(video, 'duration', { get: () => duration });

		const container = mountControl(video);
		await nextTick();
		expect(timeText(container)).toBe('00:00 / 00:00');
		expect(container.textContent).not.toContain('NaN');

		duration = 65;
		video.dispatchEvent(new Event('durationchange'));
		await nextTick();
		expect(timeText(container)).toBe('00:00 / 01:05');
	});

	test('play() が reject しても未処理 rejection にならず再生中表示が戻る', async () => {
		const video = createVideo();
		Object.defineProperty(video, 'duration', { get: () => 10 });
		Object.defineProperty(video, 'paused', { get: () => true });
		let playImpl = pending;
		const calls = stubPlay(() => playImpl());

		const container = mountControl(video);
		await nextTick();

		playImpl = notSupported;
		container.querySelector<HTMLButtonElement>('button')!.click();
		await flush();
		await nextTick();

		expect(calls).toContain(video);
		expect(unhandled).toEqual([]);
		expect(container.querySelector('.ti-player-play')).not.toBeNull();
	});

	test('hasAudio が判定不能 (null) のときは無音扱いせず、ミュート・ループ・自動再生をしない', async () => {
		const calls = stubPlay(notSupported);
		const video = createVideo();

		mountControl(video);
		await flush();
		await flush();

		// 複製の再生だけが呼ばれ、元の動画は触らない
		expect(calls).toHaveLength(1);
		expect(calls[0]).not.toBe(video);
		expect(video.muted).toBe(false);
		expect(video.loop).toBe(false);
	});

	test('無音動画の自動ループ再生で play() が reject しても未処理 rejection にならない', async () => {
		const video = createVideo();
		const calls = stubPlay(media => media === video ? notSupported() : Promise.resolve());

		mountControl(video);
		await flush();
		// webkitAudioDecodedByteCount 等が無いまま playing になるので「音声なし」と判定される
		calls[0].dispatchEvent(new Event('playing'));
		await flush();
		await flush();

		expect(video.muted).toBe(true);
		expect(video.loop).toBe(true);
		expect(calls).toContain(video);
		expect(unhandled).toEqual([]);
	});

	test.each([NaN, Infinity])('duration が %s のままシークバーを操作しても例外にならず currentTime を変更しない', async (duration) => {
		stubPlay(pending);
		const video = createVideo();
		const writes: number[] = [];
		Object.defineProperty(video, 'duration', { get: () => duration });
		Object.defineProperty(video, 'currentTime', { get: () => 3, set: (v: number) => { writes.push(v); } });

		const container = mountControl(video);
		await nextTick();
		const seekbar = container.querySelector<HTMLInputElement>('input[type="range"]')!;
		seekbar.value = '0.5';
		seekbar.dispatchEvent(new Event('input'));
		await nextTick();

		expect(writes).toEqual([]);
		expect(timeText(container)).toBe('00:03 / 00:00');
	});

	test('アンマウント時に hasAudio プローブを中断して複製を解放する', async () => {
		const clones = stubPlay(pending);
		const video = createVideo();

		mountControl(video);
		await flush();
		expect(clones).toHaveLength(1);
		expect(clones[0].hasAttribute('src')).toBe(true);

		unmount?.();
		unmount = undefined;
		expect(clones[0].hasAttribute('src')).toBe(false);
	});
});

function driveFile(type: string): Misskey.entities.DriveFile {
	return {
		id: 'file',
		type,
		url: SAMPLE_URL,
		name: 'sample',
		comment: null,
		thumbnailUrl: null,
		isSensitive: false,
		size: 1,
	} as unknown as Misskey.entities.DriveFile;
}

describe('MkMediaVideo', () => {
	afterEach(cleanup);

	test('<video> は CORS モードで読み込まない (crossorigin を付けない)', () => {
		const result = render(MkMediaVideo, { props: { video: driveFile('video/mp4') } });
		const video = result.container.querySelector('video');

		expect(video).not.toBeNull();
		expect(video!.hasAttribute('crossorigin')).toBe(false);
	});
});

describe('MkMediaAudio', () => {
	afterEach(cleanup);

	async function renderAudio(duration: number) {
		const result = render(MkMediaAudio, {
			props: { audio: driveFile('audio/webm') },
			global: { directives: { hotkey: hotkeyDirective } },
		});
		const audio = result.container.querySelector('audio')!;
		const player = result.container.querySelector<HTMLElement>('[tabindex="0"]')!;
		let currentTime = 0;
		const writes: number[] = [];
		Object.defineProperty(audio, 'duration', { get: () => duration });
		Object.defineProperty(audio, 'currentTime', {
			get: () => currentTime,
			set: (v: number) => {
				writes.push(v);
				currentTime = v;
			},
		});
		audio.dispatchEvent(new Event('durationchange'));
		await nextTick();
		player.focus();
		// ボリュームが先、シークバーが最後
		const seekbar = Array.from(result.container.querySelectorAll<HTMLInputElement>('input[type="range"]')).at(-1)!;
		const pressRight = () => fireEvent.keyDown(player, { key: 'ArrowRight' });
		return { container: result.container, seekbar, writes, pressRight };
	}

	test.each([NaN, Infinity])('duration が %s でも右キーで 5 秒進み、表示とシークバーが壊れない', async (duration) => {
		const { container, seekbar, writes, pressRight } = await renderAudio(duration);

		await pressRight();
		await pressRight();
		expect(writes).toEqual([5, 10]);

		await vi.waitFor(() => expect(container.textContent).toContain('00:10'));
		expect(seekbar.value).toBe('0');
		expect(seekbar.getAttribute('style')).toContain('--value: 0%');
		expect(container.innerHTML).not.toMatch(/NaN|Infinity/);

		await fireEvent.update(seekbar, '0.5');
		expect(writes).toEqual([5, 10]);
	});

	test('duration が有限なら右キーは末尾で止まる', async () => {
		const { writes, pressRight } = await renderAudio(8);

		await pressRight();
		await pressRight();

		expect(writes).toEqual([5, 8]);
	});
});
