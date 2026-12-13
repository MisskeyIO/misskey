/* eslint-disable id-denylist */
// send usage report data to the server
// POST /api/usage [ { t: number, e: string, i: string, a: string } ]
// t: timestamp
// e: event type
// i: event initiator
// a: action

import type { GtagConsentParams } from '@/types/gtag.js';
import { generateClientTransactionId } from '@/utility/misskey-api.js';
import { miLocalStorage } from '@/local-storage.js';
import { instance } from '@/instance.js';

export interface UsageReport {
	t: number;
	e: string;
	i: string;
	a: string;
}

const analyticsEnabled = !!instance.googleAnalyticsId;

const USAGE_REPORT_BUFFER_MS = 1000;
const usageReportBuffer: UsageReport[] = [];
let usageReportBufferTimer: number | null = null;

function isUsageReportAllowed(): boolean {
	if (!analyticsEnabled) return false;
	try {
		const gtagConsent = miLocalStorage.getItemAsJson('gtagConsent') as GtagConsentParams | undefined;
		return gtagConsent?.ad_user_data === 'granted';
	} catch (error) {
		// Invalid or inaccessible consent must not interrupt ad display or navigation.
		if (error instanceof SyntaxError || (error instanceof DOMException && error.name === 'SecurityError')) return false;
		throw error;
	}
}

export function usageReport(data: UsageReport) {
	if (!isUsageReportAllowed()) return;

	usageReportBuffer.push(data);
	// 通常のリンク遷移でページが閉じる前に、広告クリックを送信経路へ渡す。
	if (data.e === 'a' && data.a === 'c') {
		sendUsageReport(true);
		return;
	}
	usageReportBufferTimer ??= window.setTimeout(() => sendUsageReport(), USAGE_REPORT_BUFFER_MS);
}

export function sendUsageReport(beforeNavigation = false) {
	if (usageReportBuffer.length === 0) return;
	const payload = usageReportBuffer.splice(0, usageReportBuffer.length);
	if (usageReportBufferTimer !== null) window.clearTimeout(usageReportBufferTimer);
	usageReportBufferTimer = null;

	if (!isUsageReportAllowed()) return;

	const fallback = () => {
		window.fetch('/api/usage', {
			method: 'POST',
			body: JSON.stringify(payload),
			cache: 'no-cache',
			credentials: 'include',
			keepalive: true,
			headers: {
				'Content-Type': 'application/json',
				'X-Client-Transaction-Id': generateClientTransactionId('misskey'),
			},
		});
	};

	if ('serviceWorker' in navigator) {
		if (navigator.serviceWorker.controller) {
			navigator.serviceWorker.controller.postMessage({
				type: 'usage-report',
				payload,
			});
			return;
		}

		if (beforeNavigation) {
			fallback();
			return;
		}

		navigator.serviceWorker.ready
			.then(registration => {
				if (!isUsageReportAllowed()) return;

				if (!registration.active) {
					fallback();
					return;
				}

				registration.active.postMessage({
					type: 'usage-report',
					payload,
				});
			})
			.catch(() => {
				if (isUsageReportAllowed()) fallback();
			});
		return;
	}

	fallback();
}
