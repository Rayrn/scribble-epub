export function createReconnectingPort({
  connectPort,
  onMessage,
  onDisconnect = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let port = null;
  let ready = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  const queuedMessages = [];

  function scheduleReconnect() {
    if (reconnectTimer !== null) return;
    const delay = Math.min(5000, 250 * (2 ** reconnectAttempts));
    reconnectAttempts += 1;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function handleDisconnect(disconnectedPort) {
    if (port !== disconnectedPort) return;
    port = null;
    ready = false;
    onDisconnect();
    scheduleReconnect();
  }

  function sendQueuedMessages() {
    while (ready && queuedMessages.length > 0) {
      const message = queuedMessages.shift();
      try {
        port.postMessage(message);
      } catch {
        queuedMessages.unshift(message);
        handleDisconnect(port);
      }
    }
  }

  function connect() {
    if (ready) return true;
    try {
      const nextPort = connectPort();
      port = nextPort;
      ready = true;
      reconnectAttempts = 0;
      if (reconnectTimer !== null) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      nextPort.onMessage.addListener(onMessage);
      nextPort.onDisconnect.addListener(() => handleDisconnect(nextPort));
      sendQueuedMessages();
      return ready;
    } catch {
      port = null;
      ready = false;
      scheduleReconnect();
      return false;
    }
  }

  function post(message, { queueWhenDisconnected = false } = {}) {
    if ((!ready || !port) && !connect()) {
      if (queueWhenDisconnected) queuedMessages.push(message);
      return false;
    }
    try {
      port.postMessage(message);
      return true;
    } catch {
      const failedPort = port;
      handleDisconnect(failedPort);
      if (queueWhenDisconnected) queuedMessages.push(message);
      return false;
    }
  }

  return {
    connect,
    post,
    get ready() { return ready; },
    get queuedCount() { return queuedMessages.length; },
  };
}
