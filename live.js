const Live = (() => {
  const instrument = 'ETH-USDT-SWAP';
  const socketUrl = 'wss://ws.okx.com:8443/ws/v5/public';
  const restUrl = 'https://www.okx.com/api/v5/public/mark-price?instType=SWAP&instId=' + instrument;
  const watchPeriod = 8000;

  function readPrice(entry) {
    if (typeof entry?.markPx !== 'string' || !entry.markPx.trim()
      || typeof entry.ts !== 'string' || !entry.ts.trim()) return null;
    const price = Number(entry.markPx);
    const ts = Number(entry.ts);
    return Number.isFinite(price) && price > 0 && Number.isSafeInteger(ts) && ts > 0 ? { price, ts } : null;
  }

  function parseWsMessage(text) {
    if (typeof text !== 'string' || text === 'pong') return null;
    try {
      const message = JSON.parse(text);
      if (message?.arg?.channel !== 'mark-price' || !Array.isArray(message.data)) return null;
      return readPrice(message.data.find((entry) => entry?.instId === instrument));
    } catch {
      return null;
    }
  }

  function parseRest(json) {
    if (json?.code !== '0' || !Array.isArray(json.data)) return null;
    return readPrice(json.data[0]);
  }

  function start({ onPrice, onStatus }) {
    let stopped = false;
    let status;
    let lastSuccess = Date.now();
    let latestTimestamp = 0;
    let activeSocket;
    let retry;
    let backoff = 2000;
    let request;

    function setStatus(next) {
      if (stopped || status === next) return;
      status = next;
      onStatus(next);
    }

    function accept(value, source) {
      const isNew = value.ts > latestTimestamp;
      if (isNew) {
        latestTimestamp = value.ts;
        lastSuccess = Date.now();
        onPrice(value.price, value.ts);
      }
      if (Date.now() - lastSuccess < watchPeriod) setStatus(source);
    }

    function socketReady() {
      return activeSocket?.lastMessage !== undefined;
    }

    async function poll() {
      if (stopped || socketReady() || request) return;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 2800);
      try {
        const response = await fetch(restUrl, { signal: controller.signal, cache: 'no-store' });
        const data = response.ok ? parseRest(await response.json()) : null;
        if (data && !stopped && !socketReady()) accept(data, 'polling');
      } catch {
        // Both feeds are retried independently.
      } finally {
        clearTimeout(timeout);
        request = undefined;
      }
    }

    function retrySocket() {
      if (stopped) return;
      retry = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    }

    function closeSocket(connection) {
      if (!connection || activeSocket !== connection) return;
      activeSocket = undefined;
      clearInterval(connection.ping);
      connection.socket.close();
      if (!stopped) retrySocket();
    }

    function connect() {
      if (stopped) return;
      let socket;
      try {
        socket = new WebSocket(socketUrl);
      } catch {
        retrySocket();
        return;
      }
      const connection = { socket, openedAt: Date.now() };
      activeSocket = connection;
      socket.addEventListener('open', () => {
        if (activeSocket !== connection) return;
        try {
          socket.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'mark-price', instId: instrument }] }));
          connection.ping = setInterval(() => {
            try { socket.send('ping'); } catch { closeSocket(connection); }
          }, 25000);
        } catch {
          closeSocket(connection);
        }
      });
      socket.addEventListener('message', (event) => {
        if (activeSocket !== connection) return;
        const value = parseWsMessage(event.data);
        if (!value || value.ts < latestTimestamp || value.ts <= (connection.lastTimestamp ?? 0)) return;
        connection.lastTimestamp = value.ts;
        connection.lastMessage = Date.now();
        backoff = 2000;
        accept(value, 'live');
      });
      socket.addEventListener('error', () => closeSocket(connection));
      socket.addEventListener('close', () => closeSocket(connection));
    }

    setStatus('connecting');
    connect();
    poll();
    const polling = setInterval(poll, 3000);
    const watch = setInterval(() => {
      if (activeSocket && Date.now() - (activeSocket.lastMessage ?? activeSocket.openedAt) >= watchPeriod) {
        closeSocket(activeSocket);
      }
      if (Date.now() - lastSuccess >= watchPeriod) setStatus('offline');
    }, 500);
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(polling);
      clearInterval(watch);
      request?.abort();
      closeSocket(activeSocket);
    };
  }

  return { start, parseWsMessage, parseRest };
})();

if (typeof window !== 'undefined') window.Live = Live;
if (typeof module !== 'undefined') module.exports = Live;
