/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { getHTMLElementOrNull } from '@/utility/get-dom-node-or-null.js';

const focusTrapElements = new Map<HTMLElement, boolean>();
const inertElements = new Set<HTMLElement>();
const ignoreElements = [
	'script',
	'style',
];
const interactableSelector = '[data-focus-trap-interactable]';

function getZIndex(el: HTMLElement): number {
	const zIndex = parseInt(window.getComputedStyle(el).zIndex || '0', 10);
	if (isNaN(zIndex)) {
		return 0;
	}
	return zIndex;
}

function updateInertElements(): void {
	let highestZIndexElement: HTMLElement | null = null;
	let highestZIndex = -Infinity;
	for (const el of focusTrapElements.keys()) {
		const zIndex = getZIndex(el);
		if (zIndex >= highestZIndex) {
			highestZIndex = zIndex;
			highestZIndexElement = el;
		}
	}

	const nextInertElements = new Set<HTMLElement>();
	if (highestZIndexElement != null) {
		const allowInteraction = focusTrapElements.get(highestZIndexElement);
		const activeTraps = Array.from(focusTrapElements.keys());
		for (let el = highestZIndexElement; el.parentElement != null && el !== window.document.body; el = el.parentElement) {
			for (const node of el.parentElement.children) {
				const sibling = getHTMLElementOrNull(node);
				if (!sibling || sibling === el || ignoreElements.includes(sibling.tagName.toLowerCase())) continue;
				if (allowInteraction && (
					sibling.matches(interactableSelector) ||
					sibling.querySelector(interactableSelector) != null ||
					activeTraps.some(trap => sibling.contains(trap))
				)) continue;

				nextInertElements.add(sibling);
			}
		}
	}

	// Restore only elements made inert by the trap, even if they have been detached.
	for (const el of inertElements) {
		if (nextInertElements.has(el)) continue;
		el.inert = false;
		inertElements.delete(el);
	}
	for (const el of nextInertElements) {
		if (el.inert) continue;
		el.inert = true;
		inertElements.add(el);
	}
}

export function focusTrap(el: HTMLElement, hasInteractionWithOtherFocusTrappedEls = false): { release: () => void; } {
	focusTrapElements.set(el, hasInteractionWithOtherFocusTrappedEls);
	updateInertElements();

	return {
		release: () => {
			if (focusTrapElements.delete(el)) updateInertElements();
		},
	};
}
