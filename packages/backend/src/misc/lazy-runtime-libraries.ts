/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

function lazyImport<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;
	return () => pending ??= load().catch(error => {
		pending = undefined;
		throw error;
	});
}

export const loadSaml = lazyImport(async () => {
	const [saml, validator] = await Promise.all([
		import('samlify'),
		import('@authenio/samlify-node-xmllint'),
	]);
	saml.setSchemaValidator(validator);
	return saml;
});

export const loadS3 = lazyImport(() => import('@aws-sdk/client-s3'));
export const loadS3Upload = lazyImport(() => import('@aws-sdk/lib-storage'));
export const loadS3HttpHandler = lazyImport(() => import('@smithy/node-http-handler'));

export const loadSharp = lazyImport(async () => {
	const { default: sharp } = await import('sharp');
	sharp.cache(false);
	return sharp;
});
export const loadSharpBmp = lazyImport(async () => {
	await loadSharp();
	return import('@misskey-dev/sharp-read-bmp');
});
export const loadNodemailer = lazyImport(() => import('nodemailer'));
export const loadWebPush = lazyImport(async () => (await import('web-push')).default);
export const loadFFmpeg = lazyImport(async () => (await import('fluent-ffmpeg')).default);
export const loadQRCode = lazyImport(() => import('qrcode'));
export const loadArchiver = lazyImport(() => import('archiver'));
