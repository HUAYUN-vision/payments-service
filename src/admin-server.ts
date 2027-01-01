import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';

export function startAdminServer(db: DataSource) {
  const assets = join(__dirname, '..', 'admin');
  const page = readFileSync(join(assets, 'index.html'), 'utf8');
  const query = readFileSync(join(assets, 'report.sql'), 'utf8');
  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '') || req.method !== 'GET') {
      res.writeHead(403).end();
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      return;
    }
    const match = /^\/report\?page=(\d{1,8})(?:&status=(paid|pending|canceled))?$/.exec(
      req.url || '',
    );
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    void sendReport(res, Number(match[1]) * 100, match[2] || null);
  }).listen(Number(process.env.ADMIN_PORT || 3003), process.env.ADMIN_BIND || '127.0.0.1');

  async function sendReport(res: ServerResponse, offset: number, status: string | null) {
    try {
      const report = await db.transaction(async (manager) => {
        await manager.query('SET TRANSACTION READ ONLY');
        await manager.query("SET LOCAL statement_timeout = '10s'");
        const [row] = await manager.query<{ report: unknown }[]>(query, [offset, status]);
        return row.report;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(report));
    } catch {
      res.writeHead(503).end('Ошибка чтения данных');
    }
  }
}
