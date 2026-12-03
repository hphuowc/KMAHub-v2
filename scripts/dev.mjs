import { existsSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');
const BACKEND_DIR = join(ROOT_DIR, 'backend');
const FRONTEND_DIR = join(ROOT_DIR, 'frontend');

function isPortListening(port, host = '127.0.0.1', timeoutMs = 400) {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function canImport(pythonExe, modulesExpr) {
  try {
    const res = spawnSync(pythonExe, ['-c', `import ${modulesExpr}`], {
      stdio: 'ignore',
      timeout: 4000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function findPythonExecutable() {
  const candidates = [
    join(BACKEND_DIR, '.venv', 'Scripts', 'python.exe'),
    join(BACKEND_DIR, 'venv', 'Scripts', 'python.exe'),
    join(ROOT_DIR, '.venv', 'Scripts', 'python.exe'),
    join(BACKEND_DIR, '.venv', 'bin', 'python'),
    join(ROOT_DIR, '.venv', 'bin', 'python'),
  ].filter((c) => existsSync(c));

  // Prefer the venv that has BOTH uvicorn and ONNX Face AI (cv2 + onnxruntime)
  for (const candidate of candidates) {
    if (canImport(candidate, 'uvicorn, cv2, onnxruntime')) return candidate;
  }
  // Fallback to any venv with uvicorn
  for (const candidate of candidates) {
    if (canImport(candidate, 'uvicorn')) return candidate;
  }
  return candidates[0] || 'python';
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // Process may have already exited
  }
}

function isBackendHealthy(url = 'http://127.0.0.1:8000/api/health', timeoutMs = 800) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolvePromise(ok);
    };
    const req = httpGet(url, (res) => {
      res.resume();
      finish(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
  });
}

async function waitForBackendReady(backendChild, maxWaitMs = 25000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    if (backendChild && backendChild.exitCode !== null) {
      return false;
    }
    if (await isBackendHealthy()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  const spawnedChildren = [];
  let shuttingDown = false;

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of spawnedChildren) {
      if (child && !child.killed) {
        killProcessTree(child.pid);
      }
    }
  };

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('exit', cleanup);

  const backendBusy = await isPortListening(8000);
  if (backendBusy) {
    console.log('[KMA Hub] Backend port 8000 is already running — reusing existing server.');
  } else {
    const pythonExe = findPythonExecutable();
    console.log(`[KMA Hub] Starting Backend (FastAPI + MySQL) via ${pythonExe}...`);
    const backendChild = spawn(
      pythonExe,
      ['-m', 'uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '8000', '--reload'],
      { cwd: BACKEND_DIR, stdio: 'inherit' }
    );
    backendChild.on('exit', (code) => {
      if (!shuttingDown && code && code !== 0) {
        console.error(`[KMA Hub] Backend exited with code ${code}`);
      }
    });
    spawnedChildren.push(backendChild);
    console.log('[KMA Hub] Waiting for Backend (http://127.0.0.1:8000/api/health)...');
    const ready = await waitForBackendReady(backendChild, 25000);
    if (ready) {
      console.log('[KMA Hub] Backend is ready on port 8000.');
    } else if (backendChild.exitCode !== null) {
      console.error('[KMA Hub] Backend stopped before becoming ready.');
      cleanup();
      process.exit(backendChild.exitCode || 1);
    } else {
      console.warn('[KMA Hub] Backend is still starting up — launching Frontend anyway.');
    }
  }

  const nodeModulesDir = join(FRONTEND_DIR, 'node_modules');
  const viteBin = join(FRONTEND_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(nodeModulesDir) || !existsSync(viteBin)) {
    console.log('[KMA Hub] Installing frontend packages (npm install)...');
    const installResult =
      process.platform === 'win32'
        ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm install'], {
            cwd: FRONTEND_DIR,
            stdio: 'inherit',
          })
        : spawnSync('npm', ['install'], { cwd: FRONTEND_DIR, stdio: 'inherit' });
    if (installResult.status !== 0) {
      console.error('[KMA Hub] npm install failed.');
      cleanup();
      process.exit(installResult.status || 1);
    }
  }

  console.log('[KMA Hub] Starting Frontend ReactJS (Vite)...');
  const frontendChild = spawn(process.execPath, [viteBin], {
    cwd: FRONTEND_DIR,
    stdio: 'inherit',
  });
  spawnedChildren.push(frontendChild);

  frontendChild.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[KMA Hub] Failed to start dev environment:', err);
  process.exit(1);
});
