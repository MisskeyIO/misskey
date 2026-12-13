/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createApp, h, ref } from 'vue';
import { EventEmitter } from 'eventemitter3';
import type { entities } from 'misskey-js';
import type { BroadcastEvents } from 'misskey-js/streaming.types.js';
import { useNote } from '@/composables/use-note.js';
import { getNoteMenu, getRenoteMenu } from '@/utility/get-note-menu.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { reactionPicker } from '@/utility/reaction-picker.js';
import * as os from '@/os.js';
import { preferState } from '../setup.unit.js';

const account = vi.hoisted(() => ({ id: 'user-1', mutedWords: [], policies: { canUseReaction: true } }));
const stream = Object.assign(new EventEmitter<Pick<BroadcastEvents, 'noteUpdated'>>(), { send: vi.fn() });
vi.mock('@/i.js', () => ({ $i: account }));
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/events.js', () => ({ useGlobalEvent: vi.fn(), globalEvents: { emit: vi.fn() } }));
vi.mock('@/stream.js', () => ({ useStream: () => stream }));
vi.mock('@/composables/use-tooltip.js', () => ({ useTooltip: vi.fn() }));
vi.mock('@/utility/please-login.js', () => ({ pleaseLogin: vi.fn().mockResolvedValue(true) }));
vi.mock('@/utility/show-moved-dialog.js', () => ({ showMovedDialog: vi.fn() }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn() }));
vi.mock('@/utility/achievements.js', () => ({ claimAchievement: vi.fn() }));
vi.mock('@/utility/reaction-picker.js', () => ({ reactionPicker: { show: vi.fn() } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn().mockResolvedValue({}), misskeyApiGet: vi.fn() }));
vi.mock('@/utility/get-note-menu.js', () => ({
	getRenoteMenu: vi.fn(() => ({ menu: [] })),
	getNoteMenu: vi.fn(() => ({ menu: [], cleanup: vi.fn() })),
}));
vi.mock('@/os.js', () => ({ post: vi.fn().mockResolvedValue(undefined), popupMenu: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/components/MkUsersTooltip.vue', () => ({ default: {} }));
vi.mock('@/components/MkReactionsViewer.details.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));

const note = {
	id: 'note-1', userId: 'user-2', user: { id: 'user-2' }, text: '投稿',
	visibility: 'public', channel: { id: 'channel-1' }, reactionAcceptance: null,
	reactions: {}, reactionCount: 0, reactionEmojis: {}, myReaction: null,
} as entities.Note;

let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
	vi.clearAllMocks();
	account.policies.canUseReaction = true;
});

afterEach(() => {
	app?.unmount();
	app = undefined;
	delete preferState.useReactionPickerForContextMenu;
});

function mountNote(
	reactionState: Pick<entities.Note, 'reactions' | 'reactionCount' | 'myReaction'> = note,
	tlDimension = ref<number | null>(null),
) {
	const el = document.createElement('div');
	let actions: ReturnType<typeof useNote> | undefined;
	app = createApp({
		setup() {
			const noteActions = useNote({
				note: { ...note, ...reactionState, createdAt: new Date().toISOString() },
			}, { renoteButton: ref(null), menuButton: ref(null) }, { tl_dimension: tlDimension });
			actions = noteActions;
			return () => h('article', { onContextmenu: noteActions.onContextmenu }, h('button', '−'));
		},
	});
	app.mount(el);
	const button = el.querySelector('button');
	if (!actions || !button) throw new Error('Note test component failed to mount');
	return { button, actions };
}

test('返信・リノート・メニューに表示中の次元を引き継ぐ', async () => {
	const dimension = ref<number | null>(1001);
	const { actions } = mountNote(note, dimension);
	await actions.reply();
	await actions.renote();
	actions.showMenu();

	expect(os.post).toHaveBeenCalledWith({ reply: expect.objectContaining({ id: note.id }), channel: note.channel, initialDimension: 1001 });
	expect(getRenoteMenu).toHaveBeenCalledWith(expect.objectContaining({ postFormDimension: 1001 }));
	expect(getNoteMenu).toHaveBeenCalledWith(expect.objectContaining({ postFormDimension: 1001 }));

	dimension.value = 0;
	await actions.reply();
	expect(os.post).toHaveBeenLastCalledWith(expect.objectContaining({ initialDimension: 0 }));
});

test.each([false, true])('ロールのリアクション利用権限を維持する（許可: %s）', async (canUseReaction) => {
	account.policies.canUseReaction = canUseReaction;
	await mountNote().actions.react();

	if (canUseReaction) {
		expect(reactionPicker.show).toHaveBeenCalledOnce();
		expect(misskeyApi).not.toHaveBeenCalled();
	} else {
		expect(misskeyApi).toHaveBeenCalledWith('notes/reactions/create', { noteId: note.id, reaction: '❤️' });
		expect(reactionPicker.show).not.toHaveBeenCalled();
	}
});

test.each(['HTTP first', 'stream first', 'HTTP only'])('右クリックで変更したリアクションを一度だけ数える (%s)', async (order) => {
	preferState.useReactionPickerForContextMenu = true;
	const { button, actions } = mountNote({
		reactions: { ':emoji_a@.:': 1 },
		reactionCount: 1,
		myReaction: ':emoji_a@.:',
	});

	const contextmenu = new PointerEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
	button.dispatchEvent(contextmenu);
	await Promise.resolve();
	expect(contextmenu.defaultPrevented).toBe(true);
	expect(reactionPicker.show).toHaveBeenCalledOnce();

	const chooseReaction = vi.mocked(reactionPicker.show).mock.calls[0][2];
	if (!chooseReaction) throw new Error('Reaction picker did not receive a selection callback');
	chooseReaction(':emoji_b:');
	if (order !== 'stream first') await Promise.resolve();

	if (order !== 'HTTP only') {
		stream.emit('noteUpdated', {
			id: note.id,
			type: 'unreacted',
			body: { userId: account.id, reaction: ':emoji_a@.:' },
		});
		stream.emit('noteUpdated', {
			id: note.id,
			type: 'reacted',
			body: { userId: account.id, reaction: ':emoji_b@.:' },
		});
	}
	await Promise.resolve();

	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('notes/reactions/create', { noteId: note.id, reaction: ':emoji_b:' });
	expect(actions.$appearNote.reactions).toEqual({ ':emoji_b@.:': 1 });
	expect(actions.$appearNote.reactionCount).toBe(1);
	expect(actions.$appearNote.myReaction).toBe(':emoji_b@.:');
});

test('自分と他のユーザーが同じリアクションを追加・削除できる', async () => {
	const { actions } = mountNote();
	const reaction = '👏';
	const react = (userId: string) => stream.emit('noteUpdated', {
		id: note.id,
		type: 'reacted',
		body: { userId, reaction },
	});
	const unreact = (userId: string) => stream.emit('noteUpdated', {
		id: note.id,
		type: 'unreacted',
		body: { userId, reaction },
	});

	react(account.id);
	react('user-3');
	react('user-3');
	expect(actions.$appearNote.reactions).toEqual({ [reaction]: 2 });
	expect(actions.$appearNote.reactionCount).toBe(2);
	expect(actions.$appearNote.myReaction).toBe(reaction);

	actions.toggleReact();
	await Promise.resolve();
	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('notes/reactions/delete', { noteId: note.id });
	unreact(account.id);
	expect(actions.$appearNote.reactions).toEqual({ [reaction]: 1 });
	expect(actions.$appearNote.reactionCount).toBe(1);
	expect(actions.$appearNote.myReaction).toBeNull();

	unreact('user-3');
	expect(actions.$appearNote.reactions).toEqual({});
	expect(actions.$appearNote.reactionCount).toBe(0);
});
