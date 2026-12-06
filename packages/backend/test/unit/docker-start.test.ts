/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';

const startupScript = fileURLToPath(new URL('../../../../scripts/docker-start.sh', import.meta.url));

function runStartup(t: TestContext, args: string[], overrides: NodeJS.ProcessEnv = {}) {
	const root = mkdtempSync(join(tmpdir(), 'misskey docker-start-'));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

	const backend = join(root, 'packages/backend');
	const script = join(root, 'scripts/docker-start.sh');
	mkdirSync(dirname(script), { recursive: true });
	copyFileSync(startupScript, script);

	const files = {
		'package.json': '{"type":"module"}',
		'scripts/compile_config.js': `
			console.log('compile');
			process.exitCode = Number(process.env.COMPILE_EXIT ?? 0);
		`,
		'node_modules/.bin/typeorm': `#!/usr/bin/env node

			console.log(JSON.stringify(process.argv.slice(2)));
			process.exitCode = Number(process.env.MIGRATE_EXIT ?? 0);
		`,
		'built/entry.js': `
			console.log(JSON.stringify({ pid: process.pid, flags: process.execArgv }));
		`,
	};
	for (const [name, source] of Object.entries(files)) {
		const path = join(backend, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, source, { mode: name === 'node_modules/.bin/typeorm' ? 0o755 : 0o644 });
	}

	const env = { ...process.env };
	delete env.MK_NODE_ARGS;
	const result = spawnSync('/bin/sh', [script, ...args], {
		cwd: tmpdir(),
		env: { ...env, ...overrides },
		encoding: 'utf8',
		timeout: 5000,
	});
	assert.ifError(result.error);
	return result;
}

test('Docker startup script has valid POSIX shell syntax', () => {
	const result = spawnSync('/bin/sh', ['-n', startupScript], { encoding: 'utf8' });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
});

test('compiles config and execs Node with all supplied flags', (t) => {
	const flags = ['--max-old-space-size=1024', '--no-warnings'];
	const result = runStartup(t, [], { MK_NODE_ARGS: flags.join(' ') });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, `compile\n${JSON.stringify({ pid: result.pid, flags })}\n`);
});

test('execs Node with an explicitly empty MK_NODE_ARGS', (t) => {
	const result = runStartup(t, [], { MK_NODE_ARGS: '' });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, `compile\n${JSON.stringify({ pid: result.pid, flags: [] })}\n`);
});

test('runs migrations after config compilation and before exec with MK_NODE_ARGS unset', (t) => {
	const result = runStartup(t, ['--migrate']);
	assert.equal(result.status, 0, result.stderr);
	const migrationArgs = JSON.stringify(['migration:run', '-d', 'ormconfig.js']);
	assert.equal(result.stdout, `compile\n${migrationArgs}\n${JSON.stringify({ pid: result.pid, flags: [] })}\n`);
});

test('stops startup if config compilation or migration fails', (t) => {
	const compile = runStartup(t, ['--migrate'], { COMPILE_EXIT: '13' });
	assert.equal(compile.status, 13, compile.stderr);
	assert.equal(compile.stdout, 'compile\n');

	const migrate = runStartup(t, ['--migrate'], { MIGRATE_EXIT: '14' });
	assert.equal(migrate.status, 14, migrate.stderr);
	assert.equal(migrate.stdout, 'compile\n["migration:run","-d","ormconfig.js"]\n');
});

test('rejects unknown options and extra arguments before doing any work', (t) => {
	for (const args of [['--unknown'], ['--migrate', 'extra']]) {
		const result = runStartup(t, args);
		assert.equal(result.status, 2);
		assert.equal(result.stdout, '');
		assert.match(result.stderr, /^Usage: .*docker-start\.sh \[--migrate\]\n$/);
	}
});
