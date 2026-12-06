/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import seedrandom from 'seedrandom';
import { describe, expect, test, vi } from 'vitest';
import { ImageCompositor } from '@/lib/ImageCompositor.js';
import { FXS } from '@/utility/image-effector/fxs.js';

const shaders = import.meta.glob<string>('/src/utility/image-compositor-functions/*.glsl', { eager: true, import: 'default' });

test('every registered effect uses a processed shader and every shader is registered', () => {
	expect(new Set(Object.values(FXS).map(effect => effect.fn.shader))).toEqual(new Set(Object.values(shaders)));
});

test.each(Object.entries(shaders))('%s generates a WebGL2 fragment shader within 32 uniform vectors', (_file, shader) => {
	const source = shader.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
	expect(source).toMatch(/^#version 300 es\b/);
	expect(source).not.toMatch(/^\s*#include\b/m);
	expect(source).toMatch(/\bvoid\s+main\s*\(\s*\)/);

	let vectors = 0;
	for (const declaration of source.matchAll(/\buniform\s+([^;]+);/g)) {
		const match = /^(?:(?:lowp|mediump|highp)\s+)?(\w+)\s+\w+\s*(?:\[(\d+)\])?$/.exec(declaration[1].trim());
		if (!match) throw new Error(`Unsupported uniform declaration: ${declaration[0]}`);
		const [, type, length = '1'] = match;
		const columns = /^mat([234])(?:x[234])?$/.exec(type);
		expect(type).toMatch(/^(?:bool|int|uint|float|[biu]?vec[234]|sampler2D|mat[234](?:x[234])?)$/);
		// Reserve a whole vector per element and matrix column, even when the driver can pack them.
		vectors += Number(length) * (columns ? Number(columns[1]) : 1);
	}

	expect(vectors).toBeGreaterThan(0);
	expect(vectors).toBeLessThanOrEqual(32);
});

// Happy DOM does not implement WebGL. Use the compositor's real program and texture setup with a GL stub.
function createCompositor() {
	const canvas = document.createElement('canvas');
	const gl = {
		ARRAY_BUFFER: 0x8892,
		STATIC_DRAW: 0x88E4,
		VERTEX_SHADER: 0x8B31,
		FRAGMENT_SHADER: 0x8B30,
		TEXTURE_2D: 0x0DE1,
		TEXTURE0: 0x84C0,
		TEXTURE1: 0x84C1,
		RGBA32F: 0x8814,
		RGBA: 0x1908,
		FLOAT: 0x1406,
		NEAREST: 0x2600,
		viewport: vi.fn(),
		createBuffer: vi.fn(),
		bindBuffer: vi.fn(),
		bufferData: vi.fn(),
		createTexture: vi.fn(() => ({})),
		bindTexture: vi.fn(),
		texParameteri: vi.fn(),
		texImage2D: vi.fn(),
		activeTexture: vi.fn(),
		createShader: vi.fn(() => ({})),
		shaderSource: vi.fn(),
		compileShader: vi.fn(),
		getShaderParameter: vi.fn(() => true),
		createProgram: vi.fn(() => ({})),
		attachShader: vi.fn(),
		linkProgram: vi.fn(),
		getProgramParameter: vi.fn(() => true),
		getAttribLocation: vi.fn(),
		vertexAttribPointer: vi.fn(),
		enableVertexAttribArray: vi.fn(),
		bindFramebuffer: vi.fn(),
		useProgram: vi.fn(),
		getUniformLocation: vi.fn((_program: WebGLProgram, name: string) => name),
		uniform1i: vi.fn(),
		uniform1f: vi.fn(),
		uniform2f: vi.fn(),
		uniform2fv: vi.fn(),
		uniform3f: vi.fn(),
		drawArrays: vi.fn(),
		deleteProgram: vi.fn(),
		deleteTexture: vi.fn(),
	};

	Object.defineProperty(canvas, 'getContext', { value: () => gl });
	const functions = Object.fromEntries(Object.entries(FXS).map(([name, effect]) => [name, effect.fn]));
	const compositor = new ImageCompositor({ canvas, renderWidth: 360, renderHeight: 640, image: null, functions });
	return { compositor, gl };
}

test.each(Object.entries(FXS))('%s binds declared uniforms for its default settings', (name, { fn, uiDefinition }) => {
	const { compositor, gl } = createCompositor();
	const params = Object.fromEntries(Object.entries(uiDefinition.params).map(([key, value]) => [key, value.default]));
	compositor.render([{ id: 'layer-1', functionId: name, params }]);

	expect(gl.shaderSource).toHaveBeenLastCalledWith(expect.anything(), fn.shader);
	for (const setter of [gl.uniform1i, gl.uniform1f, gl.uniform2f, gl.uniform3f]) {
		for (const [name, ...values] of setter.mock.calls) {
			expect(typeof name).toBe('string');
			if (name.startsWith('u_') && name !== 'u_invert') {
				expect(fn.shader).toMatch(new RegExp(`\\b${name}\\s*;`));
			}
			expect(values.every(Number.isFinite)).toBe(true);
		}
	}
	expect(gl.drawArrays).toHaveBeenCalledTimes(1);
	compositor.destroy(false);
});

describe('glitch shift data', () => {
	test('preserves the seeded tearing pattern, signed strength and strip height at the UI maximum', () => {
		const { compositor, gl } = createCompositor();
		const params = { amount: 100, strength: -0.2, size: 0.03125, channelShift: 2, seed: 37 };
		compositor.render([{ id: 'layer-1', functionId: 'tearing', params }]);

		const rng = seedrandom('37');
		const expected = new Float32Array(Array.from({ length: 100 }, () => [
			rng(), (1 - rng() * 2) * params.strength, rng() * params.size, 0,
		]).flat());
		expect(gl.texImage2D).toHaveBeenCalledExactlyOnceWith(gl.TEXTURE_2D, 0, gl.RGBA32F, 100, 1, 0, gl.RGBA, gl.FLOAT, expected);
		expect(gl.uniform1i).toHaveBeenCalledWith('u_amount', 100);
		expect(gl.uniform1i).toHaveBeenCalledWith('u_shifts', 1);
		expect(gl.uniform1f).toHaveBeenCalledWith('u_channelShift', 2);
		compositor.destroy(false);
	});

	test('preserves seeded block coordinates and sends width and height once at the UI maximum', () => {
		const { compositor, gl } = createCompositor();
		const params = { amount: 100, strength: 0.45, width: 0.17, height: 0.03, channelShift: 0.25, seed: 61 };
		compositor.render([{ id: 'layer-1', functionId: 'blockNoise', params }]);

		const rng = seedrandom('61');
		const expected = new Float32Array(Array.from({ length: 100 }, () => [
			rng(), rng(), (1 - rng() * 2) * params.strength, 0,
		]).flat());
		expect(gl.texImage2D).toHaveBeenCalledExactlyOnceWith(gl.TEXTURE_2D, 0, gl.RGBA32F, 100, 1, 0, gl.RGBA, gl.FLOAT, expected);
		expect(gl.uniform1i).toHaveBeenCalledWith('u_amount', 100);
		expect(gl.uniform1i).toHaveBeenCalledWith('u_shifts', 1);
		expect(gl.uniform2f).toHaveBeenCalledExactlyOnceWith('u_shiftSize', 0.17, 0.03);
		expect(gl.uniform1f).toHaveBeenCalledWith('u_channelShift', 0.25);
		compositor.destroy(false);
	});

	test.each(['tearing', 'blockNoise'])('%s refreshes data when the seed or amount changes and reuses the texture', (functionId) => {
		const { compositor, gl } = createCompositor();
		const params = { strength: 0.1, size: 0.2, width: 0.1, height: 0.2, channelShift: 0 };
		const render = (amount: number, seed: number) => {
			compositor.render([{ id: 'layer-1', functionId, params: { ...params, amount, seed } }]);
			return gl.texImage2D.mock.lastCall?.[8];
		};

		const data = render(3, 1);
		expect(render(3, 1)).toEqual(data);
		expect(render(3, 2)).not.toEqual(data);
		expect(render(1, 1)).toEqual(data.slice(0, 4));
		expect(render(0, 1)).toEqual(new Float32Array(4));
		expect(gl.uniform1i).toHaveBeenCalledWith('u_amount', 0);
		expect(render(500, 1)).toHaveLength(128 * 4);
		expect(gl.uniform1i).toHaveBeenCalledWith('u_amount', 128);
		expect(gl.createTexture).toHaveBeenCalledTimes(2);
		expect(gl.activeTexture.mock.lastCall).toEqual([gl.TEXTURE0]);
		const texture = gl.createTexture.mock.results[1].value;
		expect(gl.bindTexture).toHaveBeenLastCalledWith(gl.TEXTURE_2D, texture);
		compositor.destroy(false);
		expect(gl.deleteTexture).toHaveBeenCalledWith(texture);
	});
});
