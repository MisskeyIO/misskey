/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type * as Misskey from 'misskey-js';

export type NoteVisibility = typeof Misskey.noteVisibilities[number];

// 返信先・引用元として公開範囲と連合設定を制約するノート
export type PostFormTargetNote = {
	visibility: NoteVisibility;
	localOnly?: boolean;
};

// 公開範囲が狭いほど大きい
export const visibilityRank = {
	public: 0,
	home: 1,
	followers: 2,
	specified: 3,
} as const satisfies Record<NoteVisibility, number>;

// サーバーは返信先・引用元より広い公開範囲を黙って狭めるので、選べる最も広い公開範囲を返す。
export function narrowestTargetVisibility(targets: readonly (PostFormTargetNote | null | undefined)[]): NoteVisibility {
	let narrowest: NoteVisibility = 'public';
	for (const target of targets) {
		if (target != null && visibilityRank[target.visibility] > visibilityRank[narrowest]) {
			narrowest = target.visibility;
		}
	}
	return narrowest;
}

export function clampVisibility(visibility: NoteVisibility, min: NoteVisibility): NoteVisibility {
	return visibilityRank[visibility] < visibilityRank[min] ? min : visibility;
}

// サーバーは連合なしのノートへの返信・引用を連合なしにする。
export function isAnyTargetLocalOnly(targets: readonly (PostFormTargetNote | null | undefined)[]): boolean {
	return targets.some(target => target?.localOnly === true);
}
