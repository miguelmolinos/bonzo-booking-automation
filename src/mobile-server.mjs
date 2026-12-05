#!/usr/bin/env node
import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bookRehearsalRoom } from './book-room.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIR = path.resolve(__dirname, '../mobile');
const PORT = Number(process.env.MOBILE_SERVER_PORT || 8787);
const HOST = process.env.MOBILE_SERVER_HOST || '0.0.0.0';
const API_TOKEN = process.env.MOBILE_API_TOKEN || '';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

let bookingInProgress = false;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, { ok: true, busy: bookingInProgress, priority: process.env.BONZO_ROOM_PRIORITY || '2,7,8,5,6' });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/book') {
    if (API_TOKEN) {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (token !== API_TOKEN) {
        sendJson(res, 401, { ok: false, error: 'Token de autorización inválido.' });
        return;
      }
    }

    if (bookingInProgress) {
      sendJson(res, 409, { ok: false, error: 'Ya hay una reserva en curso. Espera unos segundos.' });
      return;
    }

    let payload;
    try {
      payload = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'JSON de entrada inválido.' });
      return;
    }

    bookingInProgress = true;
    try {
      const result = await bookRehearsalRoom({
        date: payload.date,
        start: payload.start,
        end: payload.end,
        room: payload.room || undefined,
        notes: payload.notes || undefined,
        dryRun: Boolean(payload.dryRun),
        headed: false,
      });
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const status = err.code === 'NO_PREFERRED_ROOM_AVAILABLE' ? 409 : 500;
      sendJson(res, status, {
        ok: false,
        code: err.code || 'BOOKING_ERROR',
        error: err.message,
        triedRooms: err.triedRooms || [],
      });
    } finally {
      bookingInProgress = false;
    }
    return;
  }

  // Servir archivos estáticos del acceso directo móvil (PWA)
  if (req.method === 'GET') {
    const cleanPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const targetFile = path.resolve(MOBILE_DIR, '.' + cleanPath);
    if (!targetFile.startsWith(MOBILE_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    try {
      const content = await fs.readFile(targetFile);
      const ext = path.extname(targetFile);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(content);
      return;
    } catch {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
  }

  res.writeHead(405);
  res.end('Method Not Allowed');
});

server.listen(PORT, HOST, () => {
  console.log(`\n📱 Servidor móvil de Bonzo Reservas activo en http://${HOST}:${PORT}`);
  console.log(`   • Abre esta dirección en tu móvil (misma Wi-Fi, Tailscale o Cloudflare Tunnel)`);
  console.log(`   • Pulsa "Añadir a pantalla de inicio" para instalar el icono en tu teléfono.\n`);
});
