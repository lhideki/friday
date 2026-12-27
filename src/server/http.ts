import type {IncomingMessage, Server, ServerResponse} from 'node:http';
import {maxBodyBytes} from '../planning/attachments.ts';

const types: Record<string, string> = {
  txt: 'text/plain',
  html: 'text/html',
  js: 'application/javascript',
  css: 'text/css',
  json: 'application/json',
  md: 'text/markdown',
  csv: 'text/csv',
  pdf: 'application/pdf',
  png: 'image/png',
  svg: 'image/svg+xml'
};
const svgPolicy = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
const dashboardPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function portFor(server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('待ち受けポートを確認できません。');
  return address.port;
}

export function sameHost(req: IncomingMessage, port: number) {
  const {host, origin} = req.headers;
  return (host === '127.0.0.1:' + port || host === 'localhost:' + port) && (!origin || origin === 'http://' + host);
}

export function replyTo(res: ServerResponse) {
  return (status: number, data: unknown, type = 'json', download?: string) => {
    const mime = types[type] ?? 'application/octet-stream';
    const binary = ['png', 'pdf'].includes(type);
    res.writeHead(status, {
      'Content-Type': download ? 'application/octet-stream' : mime + (binary ? '' : '; charset=utf-8'),
      ...(download ? {'Content-Disposition': 'attachment; filename="' + download + '"'} : {}),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': download ? "default-src 'none'; sandbox" : type === 'svg' ? svgPolicy : dashboardPolicy
    });
    res.end(type === 'json' && typeof data !== 'string' ? JSON.stringify(data) : data);
  };
}

export async function readBody(req: IncomingMessage, path: string): Promise<unknown> {
  const max = ['/api/plan', '/api/runs', '/api/runs/delete'].includes(path) ? maxBodyBytes : 6000;
  const tooLong = () => Object.assign(Error('入力が長すぎます'), {status: 413});
  if (Number(req.headers['content-length']) > max) throw tooLong();
  let raw = '',
    size = 0;
  req.setEncoding('utf8');
  for await (const part of req) {
    size += Buffer.byteLength(part);
    if (size > max) throw tooLong();
    raw += part;
  }
  return JSON.parse(raw);
}

export function replyError(res: ServerResponse, err: unknown) {
  if (res.destroyed || res.writableEnded) return;
  const code = err instanceof Error && 'status' in err ? err.status : 400;
  const status = code === 404 || code === 409 || code === 413 ? code : 400;
  const error = err instanceof Error && err.name === 'Error' ? err.message : 'リクエストを確認してください';
  replyTo(res)(status, {error});
}
