/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, test, vi } from 'vitest';
import Connection, { MAX_SEND_BUFFER_BYTES } from '@/server/api/stream/Connection.js';

const connections: Connection[] = [];

afterEach(() => {
	for (const connection of connections.splice(0)) connection.dispose();
});

async function setupConnection() {
	const connection = new Connection(
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{} as never,
		{ user: undefined, token: null },
	);
	connections.push(connection);
	const ws = Object.assign(new EventEmitter(), {
		readyState: WebSocket.OPEN as number,
		bufferedAmount: 0,
		send: vi.fn(),
		terminate: vi.fn(),
	});
	await connection.listen(new EventEmitter(), ws as never);

	async function receive(frame: string | Buffer) {
		const data = typeof frame === 'string' ? Buffer.from(frame) : frame;
		// The handler is async: wait for every listener to finish
		await Promise.all(ws.listeners('message').map(listener => listener(data)));
	}

	return { ws, receive };
}

describe('stream ping', () => {
	test.each([
		['a plain-text ping', 'ping'],
		['a JSON ping', '{"type":"ping"}'],
	])('answers %s with a pong', async (_, frame) => {
		const { ws, receive } = await setupConnection();

		await receive(frame);

		expect(ws.send).toHaveBeenCalledExactlyOnceWith('{"type":"pong"}');
	});

	test('answers every ping', async () => {
		const { ws, receive } = await setupConnection();

		await receive('ping');
		await receive('ping');

		expect(ws.send).toHaveBeenCalledTimes(2);
	});

	test.each([
		['the legacy heartbeat', 'h'],
		['JSON null', 'null'],
		['a JSON number', '1'],
		['a JSON array', '["ping"]'],
		['malformed JSON', '{"type":'],
		['a ping with surrounding text', 'ping!'],
	])('stays silent for %s', async (_, frame) => {
		const { ws, receive } = await setupConnection();

		await receive(frame);

		expect(ws.send).not.toHaveBeenCalled();
		expect(ws.terminate).not.toHaveBeenCalled();
	});

	test('does not write a pong to a socket that is no longer open', async () => {
		const { ws, receive } = await setupConnection();
		ws.readyState = WebSocket.CLOSING;

		await receive('ping');

		expect(ws.send).not.toHaveBeenCalled();
	});

	test('terminates instead of buffering a pong past the send budget', async () => {
		const { ws, receive } = await setupConnection();
		ws.bufferedAmount = MAX_SEND_BUFFER_BYTES;

		await receive('ping');

		expect(ws.send).not.toHaveBeenCalled();
		expect(ws.terminate).toHaveBeenCalledOnce();
	});
});
