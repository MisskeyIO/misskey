/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import { parse } from 'vue/compiler-sfc';
import { compileString } from 'sass-embedded';
import type { ElementNode, TemplateChildNode } from '@vue/compiler-core';
import note from '@/components/MkNote.vue?raw';

const { descriptor } = parse(note);

function styleRule(selector: string): CSSStyleDeclaration {
	const stylesheet = new CSSStyleSheet();
	stylesheet.replaceSync(compileString(descriptor.styles[0].content).css);
	const rule = Array.from(stylesheet.cssRules)
		.filter(rule => rule instanceof CSSStyleRule)
		.find(rule => rule.selectorText === selector);
	return rule?.style ?? expect.unreachable(`Expected a ${selector} rule`);
}

function isElement(node: TemplateChildNode): node is ElementNode {
	return node.type === 1;
}

function findElement(nodes: TemplateChildNode[], predicate: (node: ElementNode) => boolean): ElementNode | undefined {
	for (const node of nodes.filter(isElement)) {
		if (predicate(node)) return node;
		const found = findElement(node.children, predicate);
		if (found) return found;
	}
	return undefined;
}

function directiveExpression(node: ElementNode, name: string, arg?: string): string | undefined {
	for (const prop of node.props) {
		if (prop.type !== 7 || prop.name !== name) continue;
		if (arg != null && !(prop.arg?.type === 4 && prop.arg.content === arg)) continue;
		if (prop.exp?.type === 4) return prop.exp.content;
	}
	return undefined;
}

test('たたまれた本文は最大高さの外側をペイント封じ込めで確実にクリップする', () => {
	const contentCollapsed = styleRule('.contentCollapsed');
	expect(contentCollapsed.getPropertyValue('max-height')).toBe('9em');
	expect(contentCollapsed.getPropertyValue('position')).toBe('relative');
	expect(contentCollapsed.getPropertyValue('overflow')).toBe('clip');
	expect(contentCollapsed.getPropertyValue('contain')).toBe('paint');
});

test('「たたむ」ボタンの sticky はペイント封じ込めが付かない展開時にだけ描画される', () => {
	expect(styleRule('.showLess').getPropertyValue('position')).toBe('sticky');

	const templateChildren = descriptor.template?.ast?.children ?? expect.unreachable('Expected a template');
	const content = findElement(templateChildren, node => directiveExpression(node, 'bind', 'class')?.includes('$style.contentCollapsed') ?? false)
		?? expect.unreachable('Expected the collapsible content element');
	expect(directiveExpression(content, 'bind', 'class')).toContain('[$style.contentCollapsed]: collapsed');

	const showLess = findElement(content.children, node => directiveExpression(node, 'bind', 'class') === '$style.showLess')
		?? expect.unreachable('Expected the show-less button');
	expect(directiveExpression(showLess, 'else-if')).toBe('isLong && !collapsed');
});
