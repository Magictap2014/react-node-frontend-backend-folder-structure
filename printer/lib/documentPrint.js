// Prints a document (PDF, PNG or JPG) through a saved setup page.
//
// The setup page (/conf) decides the paper size, the logical print area and the printer. The document is fitted
// inside the logical print area (keeping its proportions, centred) and sent to that printer through CUPS.
//
// The setup is read from the server on every print, so edits made on /conf apply at once. If the server cannot be
// reached, the last copy this driver saw is used (stored in .cache/setups.json).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { PDFDocument } = require('pdf-lib');
const { discoverPrinters } = require('./discovery');
const { resolvePaper, resolveLogicalArea } = require('./layout');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const MM_TO_PT = 72 / 25.4; // PDF units are points
const CACHE_FILE = path.join(__dirname, '..', '.cache', 'setups.json');
const DOCUMENT_TYPES = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' };
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const SERVER_TIMEOUT_MS = 10000;

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeCache(all) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(all, null, 2));
  } catch (err) {
    console.error(`Could not save the setup cache: ${err.message}`);
  }
}

/** The saved setup page: from the server when reachable, otherwise the last copy this driver saw. */
async function loadSetup({ serverUrl, socketPath, setupId }) {
  const prefix = socketPath.replace(/\/socket\.io\/?$/, '').replace(/\/+$/, ''); // e.g. /printing-press
  const url = `${serverUrl}${prefix}/api/print/setups/${encodeURIComponent(setupId)}`;
  const cache = readCache();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) });
    if (res.status === 404) throw httpError(404, `Setup page "${setupId}" does not exist on the server`);
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const record = await res.json();
    cache[setupId] = { name: record.name, config: record.config, savedAt: new Date().toISOString() };
    writeCache(cache);
    return { id: setupId, name: record.name, config: record.config, source: 'server' };
  } catch (err) {
    if (err.status) throw err;
    if (cache[setupId]) return { id: setupId, ...cache[setupId], source: 'cache' };
    throw httpError(502, `Cannot reach the server for setup "${setupId}", and this driver has no saved copy of it yet (${err.message})`);
  }
}

// The server stores a setup's printer as "<deviceId>::<printer id on that device>", e.g. "office-laptop::cups:EPSON_PM_520".
const DEVICE_SEPARATOR = '::';
const localPrinterId = (printerId, deviceId) => {
  const prefix = `${deviceId}${DEVICE_SEPARATOR}`;
  return String(printerId || '').startsWith(prefix) ? printerId.slice(prefix.length) : printerId;
};

/**
 * The setup to use when a document arrives without one: the default setup if it is bound to a printer on this
 * computer, otherwise the first setup bound to one of this computer's printers. Falls back to the last choice
 * this driver saw when the server cannot be reached.
 */
async function pickDefaultSetup({ serverUrl, socketPath, deviceId }) {
  const prefix = socketPath.replace(/\/socket\.io\/?$/, '').replace(/\/+$/, '');
  const cache = readCache();
  try {
    const res = await fetch(`${serverUrl}${prefix}/api/print/setups`, { signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const { setups = [] } = await res.json();
    const mine = setups.filter((s) => String(s.printerId || '').startsWith(`${deviceId}${DEVICE_SEPARATOR}`));
    const chosen = mine.find((s) => s.isDefault) || mine[0];
    if (!chosen) throw httpError(409, 'No setup page is bound to a printer on this computer. Bind one on /conf first.');
    cache.__defaultSetupId = chosen.id;
    writeCache(cache);
    return chosen.id;
  } catch (err) {
    if (err.status) throw err;
    if (cache.__defaultSetupId) return cache.__defaultSetupId;
    throw httpError(502, `Cannot reach the server to choose a setup page, and no earlier choice is saved (${err.message})`);
  }
}

/**
 * The setup pages that may print from this computer: every page set to a printer that is TICKED for this computer
 * on the Devices list. A ticked printer with no page is skipped; an unticked printer gets nothing, even if a page
 * points at it. From the server when reachable; otherwise the last list this driver saw. Returns null only when the
 * server cannot be read and there is no saved list.
 */
async function listDeviceSetups({ serverUrl, socketPath, deviceId }) {
  const prefix = socketPath.replace(/\/socket\.io\/?$/, '').replace(/\/+$/, '');
  const cache = readCache();
  try {
    const [devicesRes, setupsRes] = await Promise.all([
      fetch(`${serverUrl}${prefix}/api/print/devices`, { signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) }),
      fetch(`${serverUrl}${prefix}/api/print/setups`, { signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) }),
    ]);
    if (!devicesRes.ok || !setupsRes.ok) throw new Error(`the server answered ${devicesRes.status}/${setupsRes.status}`);
    const { devices = [] } = await devicesRes.json();
    const { setups = [] } = await setupsRes.json();

    const device = devices.find((d) => d.id === deviceId);
    // The server learns this computer's printers only after the driver connects. Until then there is no list to trust.
    if (!device || !Array.isArray(device.printers) || device.printers.length === 0) {
      console.error('The server has no printer list for this computer yet. Keeping the print queues as they are.');
      return null;
    }
    const ticked = new Set((device?.printers || []).filter((p) => p.bound).map((p) => p.id));
    const pages = setups
      .filter((s) => s.printerId && ticked.has(s.printerId))
      .map((s) => ({ id: s.id, name: s.name, printerId: s.printerId, isDefault: Boolean(s.isDefault) }));

    cache.__deviceSetups = pages;
    writeCache(cache);
    return pages;
  } catch (err) {
    console.error(`Could not read the setup pages from the server (${err.message}). Using the last saved list.`);
    // null means "unknown": no saved list exists, so the caller must not treat it as "nothing is bound".
    return Array.isArray(cache.__deviceSetups) ? cache.__deviceSetups : null;
  }
}

/** Draws the document, fitted inside the logical print area, on a page of the setup's paper size. Returns PDF bytes. */
async function buildDocumentPdf(config, document) {
  const kind = DOCUMENT_TYPES[document.mime];
  if (!kind) throw httpError(415, 'The document must be a PDF, PNG or JPG');
  if (typeof document.data !== 'string' || !document.data.length) throw httpError(400, 'document.data (base64) is required');
  if (document.data.length * 0.75 > MAX_DOCUMENT_BYTES) throw httpError(413, 'The document is larger than 20 MB');
  const bytes = Buffer.from(document.data, 'base64');
  if (!bytes.length) throw httpError(400, 'The document is empty');

  const paper = resolvePaper(config.paper);
  const area = resolveLogicalArea(config);
  if (!(area.width > 0 && area.height > 0)) throw httpError(409, 'The setup has no logical print area');

  const pdf = await PDFDocument.create();
  const page = pdf.addPage([paper.width * MM_TO_PT, paper.height * MM_TO_PT]);
  const pageHeight = page.getHeight();
  const box = { x: area.x * MM_TO_PT, y: area.y * MM_TO_PT, w: area.width * MM_TO_PT, h: area.height * MM_TO_PT };

  // Size of the source and a function that draws it at a given position and scale (top-left origin, points).
  let srcWidth;
  let srcHeight;
  let draw;
  if (kind === 'pdf') {
    const [embedded] = await pdf.embedPdf(bytes);
    srcWidth = embedded.width;
    srcHeight = embedded.height;
    draw = (x, top, scale) => page.drawPage(embedded, { x, y: pageHeight - top - srcHeight * scale, xScale: scale, yScale: scale });
  } else {
    const image = kind === 'png' ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
    srcWidth = image.width;
    srcHeight = image.height;
    draw = (x, top, scale) =>
      page.drawImage(image, { x, y: pageHeight - top - srcHeight * scale, width: srcWidth * scale, height: srcHeight * scale });
  }

  // Keep the proportions and fit inside the logical area; centre it.
  const scale = Math.min(box.w / srcWidth, box.h / srcHeight);
  const left = box.x + (box.w - srcWidth * scale) / 2;
  const top = box.y + (box.h - srcHeight * scale) / 2;
  draw(left, top, scale);

  return Buffer.from(await pdf.save());
}

function lp(args) {
  return new Promise((resolve, reject) => {
    execFile('lp', args, { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) return reject(httpError(502, (stderr || err.message || 'lp failed').trim()));
      resolve(String(stdout).trim());
    });
  });
}

/**
 * @param {{ setupId?: string, document: { name?: string, mime: string, data: string }, serverUrl: string, socketPath: string, deviceId: string }} request
 *   setupId is optional: without it, the default setup bound to this computer's printer is used.
 * @returns {Promise<{ job: string, printer: string, setup: string, setupSource: 'server' | 'cache' }>}
 */
async function printDocument({ setupId, document, serverUrl, socketPath, deviceId }) {
  if (setupId !== undefined && (typeof setupId !== 'string' || !setupId)) throw httpError(400, 'setupId must be a text id');
  if (!document || typeof document !== 'object') throw httpError(400, 'document is required');

  const chosenId = setupId || (await pickDefaultSetup({ serverUrl, socketPath, deviceId }));
  const setup = await loadSetup({ serverUrl, socketPath, setupId: chosenId });
  const printerId = localPrinterId(setup.config?.printerId, deviceId);
  if (!printerId) throw httpError(409, `Setup "${setup.name}" has no printer. Choose one on /conf first.`);

  const { printers, platform } = await discoverPrinters();
  if (platform !== 'cups') throw httpError(501, 'Printing a document is currently supported on Linux and macOS (CUPS) only');
  const printer = printers.find((p) => p.id === printerId);
  if (!printer) throw httpError(404, `The printer for setup "${setup.name}" is not on this computer (${printerId})`);
  if (!printer.installed) throw httpError(409, `${printer.name} is not installed as a print queue yet. Add it with CUPS (lpadmin) first.`);

  const pdfBytes = await buildDocumentPdf(setup.config, document);
  const file = path.join(os.tmpdir(), `printer-doc-${process.pid}-${Date.now()}.pdf`);
  fs.writeFileSync(file, pdfBytes);
  const title = String(document.name || 'Document').replace(/[\r\n]/g, ' ').slice(0, 60);
  try {
    const job = await lp(['-d', printer.name, '-t', title, file]);
    return { job, printer: printer.name, setup: setup.name, setupSource: setup.source };
  } finally {
    fs.rm(file, () => {});
  }
}

/**
 * Prints the document on every printer bound to this computer, each on its own setup page (its own paper size and
 * print area). A printer used by several setup pages gets one copy, on its default page (or the first one).
 * Each printer is tried on its own: one failure does not stop the others.
 */
async function printToAll({ document, serverUrl, socketPath, deviceId }) {
  const setups = await listDeviceSetups({ serverUrl, socketPath, deviceId });
  if (setups === null) throw httpError(502, 'Cannot reach the server to read the ticked printers, and no saved list exists yet.');
  if (!setups.length) throw httpError(409, 'No printer is ticked with a setup page on this computer. Tick one on /conf first.');

  const onePagePerPrinter = new Map();
  for (const setup of setups) {
    const key = setup.printerId || setup.id;
    const current = onePagePerPrinter.get(key);
    if (!current || (setup.isDefault && !current.isDefault)) onePagePerPrinter.set(key, setup);
  }

  const results = [];
  for (const setup of onePagePerPrinter.values()) {
    try {
      const printed = await printDocument({ setupId: setup.id, document, serverUrl, socketPath, deviceId });
      results.push({ ok: true, ...printed });
    } catch (err) {
      results.push({ ok: false, setup: setup.name, error: err.message });
    }
  }
  if (!results.some((r) => r.ok)) {
    throw httpError(502, `No printer could print: ${results.map((r) => `${r.setup}: ${r.error}`).join('; ')}`);
  }
  return { printers: results };
}

module.exports = { printDocument, printToAll, buildDocumentPdf, loadSetup, listDeviceSetups, httpError };
