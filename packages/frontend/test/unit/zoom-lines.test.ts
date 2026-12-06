/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import shader from '@/utility/image-compositor-functions/zoomLines.glsl';

test('zoom lines use highp before the included simplex noise permutation', () => {
	// The permutation polynomial can overflow on GPUs that implement mediump as float16.
	expect(shader).toMatch(/^#version 300 es\s+precision highp float;[\s\S]*\bvec4 permute\(/);
});
