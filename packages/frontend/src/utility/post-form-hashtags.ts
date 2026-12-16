/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 予約投稿でサーバーが行う結合（PostScheduledNoteProcessorService の appendHashtags）と同じ規則で、
// 投稿フォームのハッシュタグ欄を本文の末尾に結合する。文字数の判定と送信内容はどちらもこの結果を使う。
export function appendHashtagsToText(text: string, hashtags: string | null | undefined, enabled: boolean): string {
	if (!enabled || hashtags == null || hashtags.trim() === '') return text;
	const formatted = hashtags.trim().split(/\s+/).map(tag => tag.startsWith('#') ? tag : `#${tag}`).join(' ');
	if (text === '') return formatted;

	const lines = text.split('\n');
	const last = lines.length - 1;
	lines[last] += lines[last].trim() === '' ? formatted : ` ${formatted}`;
	return lines.join('\n');
}
