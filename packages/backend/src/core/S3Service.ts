/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { URL } from 'node:url';
import * as http from 'node:http';
import * as https from 'node:https';
import { Injectable } from '@nestjs/common';
import { loadS3, loadS3HttpHandler, loadS3Upload } from '@/misc/lazy-runtime-libraries.js';
import type { MiMeta } from '@/models/Meta.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { bindThis } from '@/decorators.js';
import type { ReadStream } from 'node:fs';
import type { DeleteObjectCommandInput, PutObjectCommandInput, S3Client } from '@aws-sdk/client-s3';
import type { NodeHttpHandlerOptions } from '@smithy/node-http-handler';

@Injectable()
export class S3Service {
	constructor(
		private httpRequestService: HttpRequestService,
	) {
	}

	@bindThis
	public async getS3Client(meta: MiMeta): Promise<S3Client> {
		const [{ S3Client }, { NodeHttpHandler }] = await Promise.all([loadS3(), loadS3HttpHandler()]);
		const u = meta.objectStorageEndpoint
			? `${meta.objectStorageUseSSL ? 'https' : 'http'}://${meta.objectStorageEndpoint}`
			: `${meta.objectStorageUseSSL ? 'https' : 'http'}://example.net`; // dummy url to select http(s) agent

		const agent = this.httpRequestService.getAgentByUrl(new URL(u), !meta.objectStorageUseProxy, true);
		const handlerOption: NodeHttpHandlerOptions = {};
		if (meta.objectStorageUseSSL) {
			handlerOption.httpsAgent = agent as https.Agent;
		} else {
			handlerOption.httpAgent = agent as http.Agent;
		}

		return new S3Client({
			endpoint: meta.objectStorageEndpoint ? u : undefined,
			credentials: (meta.objectStorageAccessKey !== null && meta.objectStorageSecretKey !== null) ? {
				accessKeyId: meta.objectStorageAccessKey,
				secretAccessKey: meta.objectStorageSecretKey,
			} : undefined,
			region: meta.objectStorageRegion ? meta.objectStorageRegion : undefined, // 空文字列もundefinedにするため ?? は使わない
			tls: meta.objectStorageUseSSL,
			forcePathStyle: meta.objectStorageEndpoint ? meta.objectStorageS3ForcePathStyle : false, // AWS with endPoint omitted
			requestHandler: new NodeHttpHandler(handlerOption),
			requestChecksumCalculation: 'WHEN_REQUIRED',
			responseChecksumValidation: 'WHEN_REQUIRED',
		});
	}

	@bindThis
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
		return client.send(new DeleteObjectCommand(input));
	}
}
