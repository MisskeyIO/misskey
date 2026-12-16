/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import { markRaw } from 'vue';
import { $i } from '@/i.js';
import { wsOrigin } from '@@/js/config.js';

// heart beat interval in ms
const HEART_BEAT_INTERVAL = 1000 * 60;

let stream: Misskey.IStream | null = null;
let timeoutHeartBeat: number | null = null;

export function useStream(): Misskey.IStream {
	if (stream) return stream;

	stream = markRaw(new Misskey.Stream(wsOrigin, $i ? {
		token: $i.token,
	} : null));

	scheduleHeartbeat();

	// A suspended page (mobile PWA in the background, sleep, network switch) can come back with a socket
	// that still reports OPEN but no longer receives anything. Check it as soon as the page is usable again.
	window.document.addEventListener('visibilitychange', () => {
		if (window.document.visibilityState !== 'visible') return;
		heartbeat();
	});
	window.addEventListener('online', heartbeat);
	// Page Lifecycle API: fired when a frozen page resumes
	window.document.addEventListener('resume', heartbeat);

	return stream;
}

function scheduleHeartbeat(): void {
	if (timeoutHeartBeat) window.clearTimeout(timeoutHeartBeat);
	timeoutHeartBeat = window.setTimeout(heartbeat, HEART_BEAT_INTERVAL);
}

function heartbeat(): void {
	if (stream != null && window.document.visibilityState === 'visible') {
		// Reconnects when a server that has answered pings stops answering
		void stream.probe();
	}
	scheduleHeartbeat();
}
