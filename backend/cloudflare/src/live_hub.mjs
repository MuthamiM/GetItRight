import { DurableObject } from 'cloudflare:workers';

export class LiveHub extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const { channel, payload } = await request.json();
      const message = JSON.stringify(payload);
      const targets =
        channel === 'all'
          ? this.ctx.getWebSockets()
          : this.ctx.getWebSockets(channel === 'telemetry' ? 'telemetry' : 'votes');
      for (const ws of targets) {
        try {
          ws.send(message);
        } catch {
          try {
            ws.close(1011, 'Send failed');
          } catch {}
        }
      }
      return Response.json({ sent: targets.length });
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const channel = url.searchParams.get('channel') === 'telemetry' ? 'telemetry' : 'votes';
    this.ctx.acceptWebSocket(server, [channel]);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(_ws, _message) {
    // Clients send keepalive pings; no echo needed.
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {}
  }
}
