import assert from "node:assert/strict";
import test from "node:test";

import { BlockSubscriptionManager } from "../src/lib/block-subscription.ts";

test("Monitor marks the subscription live on acknowledgement and delivers nested block headers", (t) => {
  let socket;
  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    sent = [];

    constructor() { socket = this; }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.readyState = MockWebSocket.CLOSED; }
  }
  const originalWebSocket = globalThis.WebSocket;
  let unsubscribe;
  globalThis.WebSocket = MockWebSocket;
  t.after(() => {
    unsubscribe?.();
    globalThis.WebSocket = originalWebSocket;
  });

  const manager = new BlockSubscriptionManager("wss://testnet.example/websocket", {});
  const blocks = [];
  unsubscribe = manager.subscribeToBlocks((block) => blocks.push(block));

  socket.readyState = MockWebSocket.OPEN;
  socket.onopen();
  assert.equal(manager.getState(), "connecting");
  assert.equal(socket.sent[0].method, "subscribe");

  socket.onmessage({ data: JSON.stringify({ id: "1", result: {} }) });
  assert.equal(manager.getState(), "connected");
  assert.deepEqual(blocks, []);

  const time = "2026-12-07T02:19:47.522334474Z";
  socket.onmessage({ data: JSON.stringify({
    id: "1",
    result: {
      query: "tm.event='NewBlockHeader'",
      data: {
        type: "tendermint/event/NewBlockHeader",
        value: { header: { height: "152038506", time } },
      },
    },
  }) });
  assert.deepEqual(blocks, [{ blockNumber: 152038506n, timestamp: Math.floor(Date.parse(time) / 1000) }]);
});
