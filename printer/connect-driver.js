// Printer driver that CONNECTS OUT to the printing-press server (for live deployments).
//
// Run this on the laptop/PC that has the printers plugged in. It opens a Socket.IO connection to the server's
// /printer-drivers namespace, announces itself, and answers the server's requests for the printer list and
// test prints. The laptop initiates the connection, so it works behind home/office routers with no port forwarding.
//
// Settings (environment variables):
//   DRIVER_SERVER_URL    required  e.g. https://your-live-domain.com
//   DRIVER_TOKEN         required  must equal PRINTER_DRIVER_TOKEN on the server
//   DRIVER_SOCKET_PATH   optional  default /socket.io. Use /printing-press/socket.io if the site is served under that prefix
//   DRIVER_ID            optional  default: this computer's hostname. Keep it the same so saved printers stay valid
//   DRIVER_LOCAL_PORT    optional  default 9124. Local print API for programs on this computer (127.0.0.1 only):
//                                  POST /print  { setupId, document: { name, mime, data (base64) } }  see print-client.js

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') }); // optional settings file next to this script
const { io } = require('socket.io-client');
const { discoverPrinters, PLATFORM } = require('./lib/discovery');
const { runTestPrint } = require('./lib/testPrintJob');
const { listSources, captureImage } = require('./lib/capture');
const { NAMESPACE, EVENTS } = require('./lib/events');
const { printDocument, printToAll, httpError } = require('./lib/documentPrint');
const { stopVirtualPrinters } = require('./lib/virtualPrinter');

const SERVER_URL = (process.env.DRIVER_SERVER_URL || '').trim().replace(/\/+$/, '');
const TOKEN = (process.env.DRIVER_TOKEN || '').trim();
const SOCKET_PATH = (process.env.DRIVER_SOCKET_PATH || '/socket.io').trim();
const DRIVER_ID = (process.env.DRIVER_ID || os.hostname()).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64) || 'driver';

const log = (message) => console.log(`[${new Date().toLocaleTimeString()}] ${message}`);

if (!SERVER_URL || !TOKEN) {
  console.error('Set DRIVER_SERVER_URL and DRIVER_TOKEN before starting the driver. See printer/README.md.');
  process.exit(1);
}

const socket = io(`${SERVER_URL}${NAMESPACE}`, {
  path: SOCKET_PATH,
  auth: { token: TOKEN, driverId: DRIVER_ID, platform: PLATFORM },
  transports: ['websocket', 'polling'],
  reconnection: true,
  reconnectionDelayMax: 30000,
});

socket.on('connect', () => log(`Connected to ${SERVER_URL} as "${DRIVER_ID}" (${PLATFORM}). Printers on this computer are now listed on the server.`));

socket.on('disconnect', (reason) => log(`Disconnected (${reason}). Reconnecting…`));

socket.on('connect_error', (err) => {
  // A rejected token will never succeed on retry, so stop instead of looping forever.
  if (/token|driverId/i.test(err.message)) {
    log(`Rejected by server: ${err.message}. Check DRIVER_TOKEN and DRIVER_ID.`);
    process.exit(1);
  }
  log(`Cannot reach ${SERVER_URL} (${err.message}). Retrying…`);
});

socket.on(EVENTS.PRINTERS_LIST_OUT, async (ack) => {
  try {
    ack(await discoverPrinters());
  } catch (err) {
    ack({ platform: PLATFORM, printers: [], warnings: [err.message] });
  }
});

socket.on(EVENTS.CAPTURE_SOURCES_OUT, async (request, ack) => {
  try {
    ack({ ok: true, ...(await listSources(request?.kind)) });
  } catch (err) {
    ack({ ok: false, status: err.status || 500, error: err.message });
  }
});

socket.on(EVENTS.CAPTURE_IMAGE_OUT, async (request, ack) => {
  try {
    const image = await captureImage(request || {});
    log(`Captured a ${request.kind} image from ${request.id}`);
    ack({ ok: true, ...image });
  } catch (err) {
    log(`Capture failed: ${err.message}`);
    ack({ ok: false, status: err.status || 500, error: err.message });
  }
});

socket.on(EVENTS.PRINT_TEST_OUT, async (request, ack) => {
  try {
    const result = await runTestPrint(request || {});
    log(`Test print sent to ${result.printer} (job ${result.job})`);
    ack({ ok: true, ...result });
  } catch (err) {
    log(`Test print failed: ${err.message}`);
    ack({ ok: false, status: err.status || 500, error: err.message });
  }
});

// ---------- Local print API: programs on this computer print through a saved setup page ----------

const LOCAL_PORT = Number(process.env.DRIVER_LOCAL_PORT) || 9124;
const LOCAL_HOST = '127.0.0.1'; // never the network: only this computer can reach it
const LOCAL_MAX_BODY_BYTES = 30 * 1024 * 1024; // a 20 MB document arrives base64-encoded

const isLoopback = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > LOCAL_MAX_BODY_BYTES) {
        reject(httpError(413, 'Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(httpError(400, 'Body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const localServer = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, `http://${LOCAL_HOST}`);
    // A web page in a browser always sends Origin on cross-site requests. Only programs on this computer may print.
    if (req.headers.origin) throw httpError(403, 'Browser pages cannot use the local print API');
    if (!isLoopback(req.socket.remoteAddress)) throw httpError(403, 'Local connections only');
    // Blocks DNS-rebinding: a hostname that resolves to 127.0.0.1 is still refused unless it is localhost.
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (host !== LOCAL_HOST && host !== 'localhost') throw httpError(403, 'Unknown host');

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { status: 'ok', serverConnected: socket.connected, platform: PLATFORM });
    }
    if (req.method === 'POST' && pathname === '/print') {
      const body = await readJson(req);
      if (body.allSetups) {
        // Broadcast: every printer bound to this computer, each on its own setup page.
        const { printers } = await printToAll({ document: body.document, serverUrl: SERVER_URL, socketPath: SOCKET_PATH, deviceId: DRIVER_ID });
        for (const p of printers) {
          if (p.ok) log(`Printed "${body.document?.name || 'document'}" with setup "${p.setup}" on ${p.printer} (job ${p.job})`);
          else log(`Not printed with setup "${p.setup}": ${p.error}`);
        }
        return sendJson(res, 200, { ok: true, printers });
      }
      const result = await printDocument({ ...body, serverUrl: SERVER_URL, socketPath: SOCKET_PATH, deviceId: DRIVER_ID });
      log(`Printed "${body.document?.name || 'document'}" with setup "${result.setup}" (${result.setupSource}) on ${result.printer} (job ${result.job})`);
      return sendJson(res, 200, { ok: true, ...result });
    }
    throw httpError(404, `No route for ${req.method} ${pathname}`);
  } catch (err) {
    const status = err.status || 500;
    log(`Local print refused (${status}): ${err.message}`);
    if (!res.headersSent) sendJson(res, status, { error: err.message || 'Driver error' });
  }
});

localServer.on('error', (err) => {
  log(`Local print API could not start on ${LOCAL_HOST}:${LOCAL_PORT} (${err.message}). Printing from other programs is unavailable until this is fixed.`);
});
localServer.listen(LOCAL_PORT, LOCAL_HOST, () => {
  log(`Local print API ready at http://${LOCAL_HOST}:${LOCAL_PORT} (POST /print)`);
});

// ---------- Network printer (IPP): Windows, macOS, Linux and Android add it as a printer; no driver install ----------
// A job sent to it prints on every printer ticked for this computer on /conf, each on its own setup page.

const { Bonjour } = require('bonjour-service');
const { createIppServer, printerIdFor } = require('./lib/ipp');

const IPP_PORT = Number(process.env.DRIVER_IPP_PORT) || 6310;
const printerId = printerIdFor(DRIVER_ID);

const ippServer = createIppServer({
  printerId,
  port: IPP_PORT,
  printJob: async (job) => {
    const result = await printToAll({
      document: { name: job.name, mime: job.mime, data: job.data.toString('base64') },
      serverUrl: SERVER_URL,
      socketPath: SOCKET_PATH,
      deviceId: DRIVER_ID,
    });
    for (const p of result.printers) {
      if (p.ok) log(`Printed "${job.name}" with setup "${p.setup}" on ${p.printer} (job ${p.job})`);
      else log(`Not printed with setup "${p.setup}": ${p.error}`);
    }
    return result;
  },
});

const bonjour = new Bonjour();
ippServer
  .listen('0.0.0.0')
  .then(() => {
    bonjour.publish({
      name: `PrintingPress ${DRIVER_ID}`,
      type: 'ipp',
      port: IPP_PORT,
      txt: {
        txtvers: '1',
        qtotal: '1',
        rp: 'ipp/print',
        ty: 'PrintingPress',
        note: DRIVER_ID,
        pdl: 'application/pdf,image/jpeg,image/png',
        Color: 'T',
        Duplex: 'F',
        URF: 'none',
        UUID: printerId,
      },
    });
    log(`PrintingPress is on the network: add a printer at http://<this computer's address>:${IPP_PORT}/ipp/print (it also appears by itself on the same Wi-Fi).`);
  })
  .catch((err) => log(`The network printer could not start on port ${IPP_PORT} (${err.message}).`));

// Old single-queue setups from earlier versions are removed once, so only the network printer is offered.
stopVirtualPrinters();

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    bonjour.unpublishAll();
    bonjour.destroy();
  } catch {
    /* already stopped */
  }
  ippServer.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
