/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/// <reference lib="esnext" />
/// <reference lib="webworker" />

import { handleBlurhashDecodeRequest } from '../utility/draw-blurhash.js';

// GPU を使わずに復号し、ピクセル列の ArrayBuffer をそのまま転送する
onmessage = (event: MessageEvent<unknown>) => {
	const response = handleBlurhashDecodeRequest(event.data);
	if (response == null) return;
	self.postMessage(response, response.pixels == null ? [] : [response.pixels.buffer]);
};
