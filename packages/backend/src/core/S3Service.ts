/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { URL } from 'node:url';
import * as http from 'node:http';
import * as https from 'node:https';
<<<<<<< HEAD
import { Injectable } from '@nestjs/common';
import { loadS3, loadS3HttpHandler, loadS3Upload } from '@/misc/lazy-runtime-libraries.js';
import type { MiMeta } from '@/models/Meta.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { bindThis } from '@/decorators.js';
import type { ReadStream } from 'node:fs';
import type { DeleteObjectCommandInput, PutObjectCommandInput, S3Client } from '@aws-sdk/client-s3';
import type { NodeHttpHandlerOptions } from '@smithy/node-http-handler';
=======
import { Inject, Injectable } from '@nestjs/common';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { NodeHttpHandler, NodeHttpHandlerOptions } from '@smithy/node-http-handler';
import { bindThis } from '@/decorators.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import type { DeleteObjectCommandInput, PutObjectCommandInput } from '@aws-sdk/client-s3';
>>>>>>> host

@Injectable()
export class S3Service {
	constructor(
		@Inject(DI.config)
		private config: Config,

		private httpRequestService: HttpRequestService,
	) {
	}

	@bindThis
<<<<<<< HEAD
	public async getS3Client(meta: MiMeta): Promise<S3Client> {
		const [{ S3Client }, { NodeHttpHandler }] = await Promise.all([loadS3(), loadS3HttpHandler()]);
		const u = meta.objectStorageEndpoint
			? `${meta.objectStorageUseSSL ? 'https' : 'http'}://${meta.objectStorageEndpoint}`
			: `${meta.objectStorageUseSSL ? 'https' : 'http'}://example.net`; // dummy url to select http(s) agent
=======
	public getS3Client(): S3Client {
		const u = `${this.config.s3?.useSSL ? 'https' : 'http'}://${this.config.s3?.endpoint ?? 'example.net'}`; // dummy url to select http(s) agent
>>>>>>> host

		const agent = this.httpRequestService.getAgentByUrl(new URL(u), !this.config.s3?.options?.useProxy, true);
		const handlerOption: NodeHttpHandlerOptions = {};
		if (this.config.s3?.useSSL) {
			handlerOption.httpsAgent = agent as https.Agent;
		} else {
			handlerOption.httpAgent = agent as http.Agent;
		}

		return new S3Client({
			endpoint: this.config.s3?.endpoint ? u : undefined,
			credentials: (this.config.s3 && (this.config.s3.accessKey !== null && this.config.s3.secretKey !== null)) ? {
				accessKeyId: this.config.s3.accessKey,
				secretAccessKey: this.config.s3.secretKey,
			} : undefined,
			region: this.config.s3?.region ?? 'us-east-1',
			tls: this.config.s3?.useSSL,
			forcePathStyle: this.config.s3?.options?.forcePathStyle ?? false, // AWS with endPoint omitted
			requestHandler: new NodeHttpHandler(handlerOption),
			requestChecksumCalculation: 'WHEN_REQUIRED',
			responseChecksumValidation: 'WHEN_REQUIRED',
		});
	}

	@bindThis
<<<<<<< HEAD
	public async upload(meta: MiMeta, input: Omit<PutObjectCommandInput, 'Body'> & { Body: PutObjectCommandInput['Body'] | (() => ReadStream) }) {
		const [client, { Upload }] = await Promise.all([this.getS3Client(meta), loadS3Upload()]);
		const partSize = (client.config.endpoint && (await client.config.endpoint()).hostname === 'storage.googleapis.com')
			? 500 * 1024 * 1024
			: 8 * 1024 * 1024;
		const { Body, ...params } = input;
		const stream = typeof Body === 'function' ? Body() : undefined;

		try {
			// Listen for file-open errors before handing the stream to the SDK.
			if (stream) await once(stream, 'open');

			return await new Upload({
				client,
				params: { ...params, Body: typeof Body === 'function' ? stream : Body },
				partSize,
			}).done();
		} finally {
			stream?.destroy();
		}
	}

	@bindThis
	public async delete(meta: MiMeta, input: DeleteObjectCommandInput) {
		const [client, { DeleteObjectCommand }] = await Promise.all([this.getS3Client(meta), loadS3()]);
=======
	public async upload(input: PutObjectCommandInput) {
		const client = this.getS3Client();
		return new Upload({
			client,
			params: input,
			partSize: (client.config.endpoint && (await client.config.endpoint()).hostname === 'storage.googleapis.com')
				? 500 * 1024 * 1024
				: 8 * 1024 * 1024,
		}).done();
	}

	@bindThis
	public delete(input: DeleteObjectCommandInput) {
		const client = this.getS3Client();
>>>>>>> host
		return client.send(new DeleteObjectCommand(input));
	}
}
