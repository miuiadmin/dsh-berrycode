import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

type RequestImage = { path: string | undefined; headers: IncomingMessage['headers']; body: Buffer };
export async function withGateway(work: (origin: string, received: RequestImage[]) => Promise<void>,
  handler: (image: RequestImage, res: ServerResponse) => void) {
  const received: RequestImage[] = [];
  const server = createServer(async (req, res) => {
    try {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(Buffer.from(chunk));
      const image = { path: req.url, headers: req.headers, body: Buffer.concat(parts) };
      received.push(image);
      handler(image, res);
    } catch {
      res.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing loopback address');
    await work(`http://127.0.0.1:${address.port}`, received);
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    server.closeAllConnections();
    await closed;
  }
}
export const configure = (origin: string) => ({ countUrl: `${origin}/count`, dispatchUrl: `${origin}/dispatch`,
  maxRequestBytes: 4096, maxResponseBytes: 4096, timeoutMs: 2000, allowInsecureLoopback: true as const });
export const boundsReceipt = (image: RequestImage) => ({ kind: 'proved-upper-bound', routeRevision: image.headers['x-berry-route-revision'],
  requestDigest: image.headers['x-berry-request-digest'], tokens: image.body.length });
export function json(res: ServerResponse, value: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}
