/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import MkAnimBg from '@/components/MkAnimBg.vue';

const vertexShader = { name: 'vertex' } as WebGLShader;
const fragmentShader = { name: 'fragment' } as WebGLShader;
const program = { name: 'program' } as WebGLProgram;
const buffer = { name: 'buffer' } as WebGLBuffer;

function createFakeGl() {
	let contextLost = false;
	const shaders = [vertexShader, fragmentShader];
	const loseContext = vi.fn(() => {
		contextLost = true;
	});
	const gl = {
		VERTEX_SHADER: 0x8b31,
		FRAGMENT_SHADER: 0x8b30,
		COMPILE_STATUS: 0x8b81,
		LINK_STATUS: 0x8b82,
		ARRAY_BUFFER: 0x8892,
		COLOR_BUFFER_BIT: 0x4000,
		FLOAT: 0x1406,
		DYNAMIC_DRAW: 0x88e8,
		TRIANGLE_STRIP: 0x0005,
		clearColor: vi.fn(),
		clear: vi.fn(),
		createBuffer: vi.fn(() => buffer),
		bindBuffer: vi.fn(),
		bufferData: vi.fn(),
		createShader: vi.fn(() => shaders.shift() ?? null),
		shaderSource: vi.fn(),
		compileShader: vi.fn(),
		getShaderParameter: vi.fn(() => true),
		createProgram: vi.fn(() => program),
		attachShader: vi.fn(),
		linkProgram: vi.fn(),
		getProgramParameter: vi.fn(() => true),
		useProgram: vi.fn(),
		getUniformLocation: vi.fn(() => ({})),
		uniform1f: vi.fn(),
		uniform2fv: vi.fn(),
		getAttribLocation: vi.fn(() => 0),
		enableVertexAttribArray: vi.fn(),
		vertexAttribPointer: vi.fn(),
		drawArrays: vi.fn(),
		viewport: vi.fn(),
		getAttachedShaders: vi.fn(() => [vertexShader, fragmentShader]),
		detachShader: vi.fn(),
		deleteShader: vi.fn(),
		deleteProgram: vi.fn(),
		deleteBuffer: vi.fn(),
		getExtension: vi.fn((name: string) => (name === 'WEBGL_lose_context' ? { loseContext } : null)),
		isContextLost: vi.fn(() => contextLost),
	};
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as Partial<WebGL2RenderingContext> as WebGL2RenderingContext);
	return { gl, loseContext, loseContextFromGpu: () => { contextLost = true; } };
}

let frames: FrameRequestCallback[] = [];

beforeEach(() => {
	frames = [];
	vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
	vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((handle) => {
		frames[handle - 1] = () => {
			throw new Error('a cancelled frame must not run');
		};
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

test('stops the animation and frees every WebGL resource when unmounted', () => {
	const { gl, loseContext } = createFakeGl();
	const { unmount } = render(MkAnimBg);
	expect(frames).toHaveLength(1);

	unmount();

	expect(window.cancelAnimationFrame).toHaveBeenCalledWith(1);
	expect(gl.detachShader.mock.calls).toEqual([[program, vertexShader], [program, fragmentShader]]);
	expect(gl.deleteShader.mock.calls).toEqual([[vertexShader], [fragmentShader]]);
	expect(gl.deleteProgram).toHaveBeenCalledWith(program);
	expect(gl.deleteBuffer).toHaveBeenCalledWith(buffer);
	expect(loseContext).toHaveBeenCalledOnce();
});

test('stops drawing when the GPU drops the context and skips the release afterwards', () => {
	const { gl, loseContext, loseContextFromGpu } = createFakeGl();
	const { container, unmount } = render(MkAnimBg);
	const canvas = container.querySelector('canvas');
	if (canvas == null) throw new Error('canvas must be rendered');

	frames[0](16);
	expect(gl.drawArrays).toHaveBeenCalledOnce();
	expect(frames).toHaveLength(2);

	loseContextFromGpu();
	canvas.dispatchEvent(new Event('webglcontextlost'));
	expect(window.cancelAnimationFrame).toHaveBeenCalledWith(2);

	unmount();
	expect(window.cancelAnimationFrame).toHaveBeenCalledOnce();
	expect(gl.deleteProgram).not.toHaveBeenCalled();
	expect(loseContext).not.toHaveBeenCalled();
});
