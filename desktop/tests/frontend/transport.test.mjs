import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createIpcTransport } from '../../frontend/src/transport/ipc-transport.ts';
import { createWsTransport } from '../../frontend/src/transport/ws-transport.ts';

class FakeSocket {
  readyState = 0;
  sent = [];
  listeners = new Map();

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  open() {
    this.readyState = 1;
    this.emit('open', {});
  }

  send(data) {
    this.sent.push(data);
  }

  receiveJson(payload) {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  close() {
    this.readyState = 3;
    this.emit('close', {});
  }
}

describe('frontend ClientTransport adapters', () => {
  it('ws-transport correlates request/response, dispatches notifications, and replays cursor on reconnect', async () => {
    const sockets = [];
    const states = [];
    const notifications = [];
    const transport = createWsTransport({
      url: 'ws://127.0.0.1:3080/ws',
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      createSocket: () => {
        const sock = new FakeSocket();
        sockets.push(sock);
        return sock;
      },
      getReplayCursor: () => ({ sessionId: 'sess-1', cursor: 42 }),
    });

    transport.onConnectionChange((state) => states.push(state));
    transport.onNotification((msg) => notifications.push(msg));

    assert.equal(transport.kind, 'ws');
    assert.equal(transport.capabilities.nativeFileDialog, false);
    assert.equal(transport.capabilities.nativeNotifications, false);

    try {
      sockets[0].open();
      assert.ok(states.includes('connected'));

      const reqPromise = transport.request('session.list', { limit: 10 });
      const outgoing = JSON.parse(sockets[0].sent[0]);
      assert.equal(outgoing.method, 'session.list');
      sockets[0].receiveJson({ id: outgoing.id, result: { sessions: ['s1'] } });
      assert.deepEqual(await reqPromise, { sessions: ['s1'] });

      sockets[0].receiveJson({ notify: 'session.event', sessionId: 'sess-1', cursor: 42 });
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].notify, 'session.event');

      // Simulate disconnect and reconnect
      sockets[0].close();
      // Outbound request while disconnected must fail immediately instead of replaying as a ghost.
      await assert.rejects(
        () => transport.request('run.submit', { text: 'should-not-replay' }),
        /ws_disconnected/,
      );
      await new Promise((r) => setTimeout(r, 35));
      assert.ok(sockets.length >= 2);
      sockets[1].open();

      const replayMessages = sockets[1].sent.map((raw) => JSON.parse(raw));
      assert.equal(
        replayMessages.some(
          (m) => typeof m.id === 'string' && m.method === 'session.attach' && m.params?.sessionId === 'sess-1' && m.params?.afterCursor === 42,
        ),
        true,
      );
      assert.equal(replayMessages.some((m) => m.method === 'run.submit'), false);
      assert.equal(replayMessages.some((m) => m.type === 'session.replay'), false);
    } finally {
      transport.close();
    }
  });

  it('replays mixed notifications and carries the reconnect-time stream watermarks', async () => {
    const sockets = [];
    const notifications = [];
    const watermarks = { text: 2, reasoning: 1 };
    const transport = createWsTransport({
      baseBackoffMs: 10,
      createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
      getReplayCursor: () => ({ sessionId: 's', cursor: 1, watermarks }),
    });
    transport.onNotification(message => notifications.push(message));
    try {
      sockets[0].open();
      sockets[0].close();
      await new Promise(resolve => setTimeout(resolve, 35));
      const socket = sockets[1];
      socket.open();
      const attach = JSON.parse(socket.sent[0]);
      socket.receiveJson({ id: attach.id, result: {
        recoveredFromDisk: true, truncated: true, nextEventSeq: 1,
        frames: [{ cursor: 2, kind: 'event', payload: { kind: 'assistant', seq: 1, text: 'saved' } }],
        provisionalOutput: { responseId: 'r', text: 'saved', reasoning: '', truncated: false },
      } });
      const next = JSON.parse(socket.sent[1]);
      socket.receiveJson({ id: next.id, result: {
        recoveredFromDisk: true, truncated: false,
        frames: [{ cursor: 3, kind: 'event', payload: { notify: 'question.settled', requestId: 'q' } }],
      } });
      assert.equal(notifications[0].event.kind, 'assistant');
      assert.equal(notifications[1].notify, 'question.settled');
      assert.deepEqual(notifications[2].watermarks, watermarks);
    } finally { transport.close(); }
  });

  it('ipc-transport wraps window.liguleDesktop with full native capabilities', async () => {
    const incomingHandlers = [];
    const sentFrames = [];
    const prev = globalThis.window;
    globalThis.window = {
      liguleDesktop: {
        notificationPermission: async () => 'granted',
        requestNotificationPermission: async () => 'granted',
        showNotification: async () => {},
        onNotificationOpen: () => () => {},
        updateTray: async () => {},
        sendHostFrame: async (frame) => {
          sentFrames.push(frame);
          const parsed = JSON.parse(frame);
          if (parsed.id) {
            queueMicrotask(() => {
              for (const fn of incomingHandlers) {
                fn(JSON.stringify({ id: parsed.id, result: { ok: true } }));
              }
            });
          }
        },
        onHostFrame: (fn) => {
          incomingHandlers.push(fn);
          return () => {};
        },
        onHostLog: () => () => {},
        onHostFault: () => () => {},
        restartHost: async () => {},
        defaultWorkspace: async () => '/ws',
        onQuitRequested: () => () => {},
        requestQuit: async () => {},
      },
    };
    try {
      const transport = createIpcTransport();
      assert.equal(transport.kind, 'ipc');
      assert.equal(transport.capabilities.nativeFileDialog, true);
      assert.equal(transport.capabilities.nativeNotifications, true);
      assert.equal(transport.capabilities.quitConfirmation, true);

      const result = await transport.request('ping', {});
      assert.deepEqual(result, { ok: true });
      assert.equal(sentFrames.length, 1);
      transport.close();
    } finally {
      globalThis.window = prev;
    }
  });
});
