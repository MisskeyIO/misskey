/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const flags = {
	onlyQueue: false,
	onlyServer: false,
	onlyStreaming: false,
	noDaemons: false,
	disableClustering: false,
	verbose: false,
	logJson: false,
	withLogTime: false,
	quiet: false,
	disableRegistration: false,
	enableCrossOriginIsolation: false,
};

for (const key of Object.keys(flags) as (keyof typeof flags)[]) {
	if (process.env['MK_' + key.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()]) flags[key] = true;
}

if (process.env.NODE_ENV === 'test') flags.disableClustering = true;
if (process.env.NODE_ENV === 'test') flags.quiet = true;
if (process.env.NODE_ENV === 'test') flags.noDaemons = true;

const modes = [
	flags.onlyQueue && 'MK_ONLY_QUEUE',
	flags.onlyServer && 'MK_ONLY_SERVER',
	flags.onlyStreaming && 'MK_ONLY_STREAMING',
].filter(Boolean);
if (modes.length > 1) {
	throw new Error(`${modes.join(', ')} are mutually exclusive`);
}

const healthCheckPortValue = process.env.MK_HEALTH_CHECK_PORT;
let healthCheckPort: number | undefined;
if (healthCheckPortValue !== undefined) {
	healthCheckPort = Number(healthCheckPortValue);
	if (!/^\d+$/.test(healthCheckPortValue) || healthCheckPort < 1 || healthCheckPort > 65535) {
		throw new Error('MK_HEALTH_CHECK_PORT must be an integer from 1 to 65535');
	}
}

const endpointAllowlist = process.env.MK_ENDPOINT_ALLOWLIST
	?.split(',')
	.map(name => name.trim())
	.filter(Boolean);

export const envOption = {
	...flags,
	healthCheckPort,
	logMemory: process.env.MK_LOG_MEMORY === 'true',
	disableStreaming: process.env.MK_DISABLE_STREAMING === 'true',
	endpointAllowlist: endpointAllowlist && new Set(endpointAllowlist),
};
