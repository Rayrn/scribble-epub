import assert from "node:assert/strict";
import test from "node:test";
import { createReconnectingPort } from "../../../extension/lib/reconnecting-port.js";

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(value) { for (const listener of listeners) listener(value); },
  };
}

function port() {
  const messages = [];
  const onMessage = event();
  const onDisconnect = event();
  return {
    messages,
    onMessage,
    onDisconnect,
    postMessage(message) { messages.push(message); },
    disconnect() { onDisconnect.emit(); },
    receive(message) { onMessage.emit(message); },
  };
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer(callback, delay) {
      const timer = { callback, delay, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) { timer.cancelled = true; },
    run(timer = timers.find((item) => !item.cancelled)) { timer.callback(); },
  };
}

test("reconnects after worker disconnect and flushes a queued Start exactly once", () => {
  const timers = fakeTimers();
  const firstPort = port();
  const reconnectedPort = port();
  let connectAttempts = 0;
  let disconnects = 0;
  const received = [];
  const connection = createReconnectingPort({
    connectPort() {
      connectAttempts += 1;
      if (connectAttempts === 2) throw new Error("Worker is still restarting");
      return connectAttempts === 1 ? firstPort : reconnectedPort;
    },
    onMessage: (message) => received.push(message),
    onDisconnect: () => { disconnects += 1; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  assert.equal(connection.connect(), true);
  firstPort.disconnect();
  assert.equal(connection.ready, false);
  assert.equal(disconnects, 1);
  assert.equal(timers.timers[0].delay, 250);
  assert.equal(connection.post({ type: "START_RUN" }, { queueWhenDisconnected: true }), false);
  assert.equal(connection.queuedCount, 1);

  timers.run(timers.timers[0]);
  assert.equal(connection.ready, true);
  assert.equal(connection.queuedCount, 0);
  assert.deepEqual(reconnectedPort.messages, [{ type: "START_RUN" }]);

  firstPort.disconnect();
  assert.equal(connection.ready, true, "a stale disconnect from the old port must not tear down the new connection");
  reconnectedPort.receive({ type: "RUNNER_STATUS", status: { running: true } });
  assert.equal(received.length, 1);
});

test("reconnect delay backs off and caps at five seconds", () => {
  const timers = fakeTimers();
  const connection = createReconnectingPort({
    connectPort() { throw new Error("Worker unavailable"); },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  for (let i = 0; i < 6; i += 1) {
    connection.connect();
    const timer = timers.timers.at(-1);
    timers.run(timer);
  }

  assert.deepEqual(timers.timers.map(({ delay }) => delay), [250, 500, 1000, 2000, 4000, 5000, 5000]);
});
