/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

type AudioDetectableMedia = HTMLMediaElement & {
	audioTracks?: ArrayLike<unknown>;
	mozHasAudio?: boolean;
	webkitAudioDecodedByteCount?: number;
};

function detectAudio(media: AudioDetectableMedia): boolean {
	return !!media.audioTracks?.length || !!media.mozHasAudio || !!media.webkitAudioDecodedByteCount;
}

function release(media: HTMLMediaElement) {
	media.pause();
	media.removeAttribute('src');
	media.load();
	media.remove();
}

/**
 * メディアに音声トラックがあるかを、ミュートした複製要素を再生して判定する。
 * 読み込み失敗・再生拒否・中断時は判定不能として null を返す。
 */
export default function hasAudio(media: HTMLMediaElement, signal?: AbortSignal): Promise<boolean | null> {
	if (signal?.aborted) return Promise.resolve(null);

	const cloned = media.cloneNode() as AudioDetectableMedia;
	cloned.muted = true;
	if (cloned instanceof HTMLVideoElement) cloned.playsInline = true;

	return new Promise((resolve) => {
		const listeners = new AbortController();
		let settled = false;

		const finish = (result: boolean | null) => {
			if (settled) return;
			settled = true;
			listeners.abort();
			release(cloned);
			resolve(result);
		};

		cloned.addEventListener('playing', () => finish(detectAudio(cloned)), { signal: listeners.signal });
		cloned.addEventListener('error', () => finish(null), { signal: listeners.signal });
		signal?.addEventListener('abort', () => finish(null), { signal: listeners.signal });

		Promise.resolve()
			.then(() => cloned.play())
			.catch(() => finish(null));
	});
}
