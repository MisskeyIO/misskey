/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, onTestFinished, test } from 'vitest';
import { focusTrap } from '@/utility/focus-trap.js';

function appendElement(parent: HTMLElement, zIndex?: number) {
	const el = document.createElement('div');
	if (zIndex != null) el.style.zIndex = String(zIndex);
	parent.append(el);
	return el;
}

function setup() {
	const root = appendElement(document.body);
	onTestFinished(() => root.remove());
	return root;
}

function trap(el: HTMLElement, allowInteraction = false) {
	const { release } = focusTrap(el, allowInteraction);
	onTestFinished(release);
	return release;
}

test.each(['direct', 'nested'])('restores a %s interactable window after a child modal closes', (placement) => {
	const root = setup();
	const page = appendElement(root);
	const postForm = appendElement(root, 100);
	const paletteBranch = appendElement(root);
	const palette = placement === 'nested' ? appendElement(paletteBranch) : paletteBranch;
	palette.setAttribute('data-focus-trap-interactable', '');
	const releasePostForm = trap(postForm, true);

	expect(paletteBranch.inert).toBe(false);
	expect(page.inert).toBe(true);

	const menu = appendElement(root, 200);
	const releaseMenu = trap(menu);

	expect(postForm.inert).toBe(true);
	expect(paletteBranch.inert).toBe(true);

	releaseMenu();

	expect(postForm.inert).toBe(false);
	expect(paletteBranch.inert).toBe(false);
	expect(palette.inert).toBe(false);
	expect(page.inert).toBe(true);

	releasePostForm();

	for (const el of [root, page, postForm, paletteBranch, palette, menu]) {
		expect(el.inert).toBe(false);
	}
});

test('restores a strict modal and then allows the remaining traps to interact', () => {
	const root = setup();
	const lower = appendElement(root, 100);
	const palette = appendElement(root);
	palette.setAttribute('data-focus-trap-interactable', '');
	const releaseLower = trap(lower, true);
	const strictBranch = appendElement(root);
	const strict = appendElement(strictBranch, 200);
	const releaseStrict = trap(strict);
	const top = appendElement(root, 300);
	const releaseTop = trap(top, true);

	expect(lower.inert).toBe(false);
	expect(strictBranch.inert).toBe(false);
	expect(palette.inert).toBe(false);

	releaseTop();

	expect(strictBranch.inert).toBe(false);
	expect(strict.inert).toBe(false);
	expect(lower.inert).toBe(true);
	expect(palette.inert).toBe(true);

	releaseStrict();

	expect(lower.inert).toBe(false);
	expect(palette.inert).toBe(false);
	releaseLower();
	expect(strictBranch.inert).toBe(false);
});

test('keeps the top modal policy when a lower modal is opened or released', () => {
	const root = setup();
	const palette = appendElement(root);
	palette.setAttribute('data-focus-trap-interactable', '');
	const top = appendElement(root, 200);
	const releaseTop = trap(top);
	const lower = appendElement(root, 100);
	const releaseLower = trap(lower, true);

	expect(top.inert).toBe(false);
	expect(lower.inert).toBe(true);
	expect(palette.inert).toBe(true);

	releaseLower();

	expect(top.inert).toBe(false);
	expect(palette.inert).toBe(true);

	const releaseReapplied = trap(top, true);
	expect(palette.inert).toBe(false);

	releaseReapplied();
	releaseTop();
	expect(lower.inert).toBe(false);
});

test('clears trap-managed inert state when the released modal has already been removed', () => {
	const root = setup();
	const page = appendElement(root);
	const popupBranch = appendElement(root);
	const modal = appendElement(popupBranch, 100);
	const modalSibling = appendElement(popupBranch);
	const alreadyInert = appendElement(root);
	alreadyInert.inert = true;
	const releaseModal = trap(modal);

	expect(page.inert).toBe(true);
	expect(modalSibling.inert).toBe(true);

	modal.remove();
	releaseModal();

	expect(page.inert).toBe(false);
	expect(modalSibling.inert).toBe(false);
	expect(alreadyInert.inert).toBe(true);
});
