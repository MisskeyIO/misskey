/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { ContextIdFactory, ModuleRef, ModulesContainer, REQUEST } from '@nestjs/core';
import { InstanceWrapper } from '@nestjs/core/injector/instance-wrapper.js';
import { Test } from '@nestjs/testing';
import { describe, expect, test, vi } from 'vitest';

@Injectable()
class Dependency {}

class WithoutRequest {
	constructor(@Inject(Dependency) public dependency: Dependency) {}
}

class WithRequest {
	constructor(
		@Inject(Dependency) public dependency: Dependency,
		@Inject(REQUEST) public request: object,
	) {}
}

describe('ModuleRef.create()', () => {
	test.each([false, true])('releases its wrappers (request context: %s)', async withRequest => {
		const app = await Test.createTestingModule({ providers: [Dependency] }).compile();

		try {
			const moduleRef = app.get(ModuleRef);
			const dependency = app.get(Dependency);
			const wrapper = [...app.get(ModulesContainer).values()]
				.find(module => module.hasProvider(Dependency))!.providers.get(Dependency)!;

			for (let i = 0; i < 3; i++) {
				if (withRequest) {
					const contextId = ContextIdFactory.create();
					const request = { id: i };
					moduleRef.registerRequestByContextId(request, contextId);
					const instance = await moduleRef.create(WithRequest, contextId);
					expect(instance.dependency).toBe(dependency);
					expect(instance.request).toBe(request);
				} else {
					const instance = await moduleRef.create(WithoutRequest);
					expect(instance.dependency).toBe(dependency);
				}
			}

			// Invalidating the dependency also visits any parents still held by Nest.
			const prototype = InstanceWrapper.prototype as unknown as { resetDependencyTreeState(): void };
			const reset = vi.spyOn(prototype, 'resetDependencyTreeState');
			wrapper.addEnhancerMetadata(new InstanceWrapper());
			expect(reset).toHaveBeenCalledTimes(1);
			expect(reset.mock.contexts[0]).toBe(wrapper);
		} finally {
			await app.close();
		}
	});
});
