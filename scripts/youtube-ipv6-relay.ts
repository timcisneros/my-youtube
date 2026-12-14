import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { isYouTubeUpstreamHost } from '../lib/youtube-upstream.js';

const tunnelLimit = 128;
const idleTimeoutMs = 60_000;
const response = (status: string) => `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

export function createYouTubeIpv6Relay(dial = connect) {
  const server = createServer({ headersTimeout: 5000 }, (_request, reply) => {
    reply.writeHead(405, { Connection: 'close' }).end();
  });
  server.maxConnections = tunnelLimit;
  server.on('connect', (request, client, head) => {
    const match = /^([a-z0-9.-]+):443$/i.exec(request.url || '');
    const host = match?.[1].toLowerCase();
    if (!host || !isYouTubeUpstreamHost(host)) {
      client.end(response('403 Forbidden'));
      return;
    }

    const upstream = dial({ port: 443, host, family: 6 });
    let connected = false;
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    (client as Socket).setTimeout(idleTimeoutMs, close);
    client.on('error', close).on('close', close);
    upstream.setTimeout(idleTimeoutMs, close);
    upstream.on('error', () => {
      if (connected) close();
      else client.end(response('502 Bad Gateway'));
    });
    upstream.on('close', hadError => {
      if (!connected && !hadError) client.end(response('502 Bad Gateway'));
    });
    upstream.once('connect', () => {
      connected = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createYouTubeIpv6Relay().listen(3128, '0.0.0.0');
}
