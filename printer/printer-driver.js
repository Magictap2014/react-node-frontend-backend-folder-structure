// Printer driver for printing-press.
//
// Run this on the device that has the printers plugged in (Linux/macOS with CUPS, or Windows).
// It serves the printer-agent contract that the backend already speaks (PRINT_MODE=agent):
//
//   GET  /health         -> { status, platform }
//   GET  /printers       -> { platform, printers: [...], warnings: [...] }   (what /conf lists)
//   POST /print/test     body { printerId, config } -> { ok, job, printer }
//
// Settings (environment variables, or the matching --flag):
//   DRIVER_PORT  / --port   default 9123  (must match PRINTER_AGENT_URL in backend/.env)
//   DRIVER_HOST  / --host   default 127.0.0.1 (use 0.0.0.0 so the backend on another machine can reach this device)

const http = require('http');
const { discoverPrinters, PLATFORM } = require('./lib/discovery');
const { runTestPrint, httpError } = require('./lib/testPrintJob');

const argValue = (flag) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
};

const PORT = Number(argValue('--port') || process.env.DRIVER_PORT) || 9123;
const HOST = argValue('--host') || process.env.DRIVER_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(httpError(400, 'Body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function handleTestPrint(req, res) {
  const body = await readJson(req);
  const result = await runTestPrint(body);
  send(res, 200, { ok: true, ...result });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://driver.local');

    if (req.method === 'GET' && pathname === '/health') {
      return send(res, 200, { status: 'ok', platform: PLATFORM });
    }
    if (req.method === 'GET' && pathname === '/printers') {
      return send(res, 200, await discoverPrinters());
    }
    if (req.method === 'POST' && pathname === '/print/test') {
      return await handleTestPrint(req, res);
    }
    throw httpError(404, `No route for ${req.method} ${pathname}`);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    if (!res.headersSent) send(res, status, { error: err.message || 'Driver error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Printer driver (${PLATFORM}) listening on http://${HOST}:${PORT}`);
  console.log(`Backend setting: PRINTER_AGENT_URL=http://<this-device-ip>:${PORT}  (use 127.0.0.1 when on the same machine)`);
});
