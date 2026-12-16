/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { NotePiningService } from '@/core/NotePiningService.js';
import type { NotesRepository, UserNotePiningsRepository } from '@/models/_.js';
import type { MiNote } from '@/models/Note.js';

test('ピン留めの削除が確定するまで解除後のプロフィール取得に進まない', async () => {
	const notes = mock<NotesRepository>();
	const pins = mock<UserNotePiningsRepository>();
	const service = new NotePiningService(
		mock(), mock(), notes, pins, mock(), mock(), mock(), mock(), mock(), mock(),
	);
	const user = { id: 'user-1', host: null };
	const note = mock<MiNote>({ id: 'note-1', userId: user.id, localOnly: true });
	notes.findOneBy.mockResolvedValue(note);
	const deletion = Promise.withResolvers<void>();
	let pinned = true;
	pins.delete.mockImplementation(async () => {
		await deletion.promise;
		pinned = false;
		return { raw: [], affected: 1 };
	});

	const response = service.removePinned(user, note.id).then(() => pinned);
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(pins.delete).toHaveBeenCalledWith({ userId: user.id, noteId: note.id });
	deletion.resolve();
	expect(await response).toBe(false);
});
