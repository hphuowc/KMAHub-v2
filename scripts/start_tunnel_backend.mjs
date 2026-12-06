/**
 * KMA Hub — Start Local FastAPI Backend + Cloudflare HTTPS Tunnel (for Vercel Frontend Demo)
 * Usage: npm run tunnel   (or: node scripts/start_tunnel_backend.mjs)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(ROOT_DIR, 'backend');

function resolvePythonBin() {
  const candidates = [
    path.join(BACKEND_DIR, '.venv', 'Scripts', 'python.exe'),
    path.join(BACKEND_DIR, '.venv', 'bin', 'python'),
    'python',
  ];
  for (const p of candidates) {
    if (p === 'python' || fs.existsSync(p)) return p;
  }
  return 'python';
}

function resolveCloudflaredBin() {
  const winDefault = 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe';
  const win64 = 'C:\\Program Files\\cloudflared\\cloudflared.exe';
  if (fs.existsSync(winDefault)) return winDefault;
  if (fs.existsSync(win64)) return win64;
  return 'cloudflared';
}

async function waitForHealth(url, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return false;
}

const pyBin = resolvePythonBin();
const cfBin = resolveCloudflaredBin();
const children = [];

function shutdown() {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[KMA Hub Tunnel] Starting Backend via ${pyBin}...`);
const backend = spawn(
  pyBin,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8000'],
  { cwd: BACKEND_DIR, stdio: 'inherit' },
);
children.push(backend);

backend.on('exit', (code) => {
  console.error(`[KMA Hub Tunnel] Backend exited with code ${code}.`);
  shutdown();
});

const healthy = await waitForHealth('http://127.0.0.1:8000/api/health');
if (!healthy) {
  console.error('[KMA Hub Tunnel] Backend failed to start on http://127.0.0.1:8000/api/health');
  shutdown();
}

console.log('[KMA Hub Tunnel] Backend is healthy! Opening Cloudflare HTTPS Tunnel...');
const tunnel = spawn(cfBin, ['tunnel', '--url', 'http://127.0.0.1:8000'], {
  cwd: ROOT_DIR,
  stdio: ['ignore', 'pipe', 'pipe'],
});
children.push(tunnel);

let printedUrl = false;
function handleTunnelChunk(chunk) {
  const text = chunk.toString();
  process.stderr.write(text);
  if (!printedUrl) {
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) {
      printedUrl = true;
      const base = match[0];
      console.log('\n====================================================================');
      console.log('  KMA HUB BACKEND HTTPS TUNNEL IS READY!');
      console.log(`  Backend Health : ${base}/api/health`);
      console.log(`  Vercel Env Var : VITE_API_BASE_URL=${base}/api`);
      console.log('====================================================================');
      console.log('  Dan gia tri VITE_API_BASE_URL vao Vercel -> Settings ->');
      console.log('  Environment Variables -> Redeploy. Giu cua so nay mo khi demo!');
      console.log('====================================================================\n');
    }
  }
}

tunnel.stdout.on('data', handleTunnelChunk);
tunnel.stderr.on('data', handleTunnelChunk);
tunnel.on('exit', (code) => {
  console.error(`[KMA Hub Tunnel] cloudflared exited with code ${code}.`);
  shutdown();
});
