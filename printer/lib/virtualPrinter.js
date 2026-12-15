// One print queue per setup page bound to this computer, so the Print dialog of any program lists the setup pages.
//
// A queue is named PP_<setupId> and its address is printingpress:/<setupId>. The printingpress CUPS backend
// (printer/cups/printingpress) sends each job to the driver for that setup page. Queues exist while the driver runs:
// they are kept in step with the setup pages (added, renamed, removed) and removed when the driver stops.
// The default queue follows the default setup page; the previous default printer is restored on stop.
//
// Linux/macOS with CUPS. The user must be in the lpadmin group, and the backend must be installed once (see README).
// Setting: DRIVER_VIRTUAL_PRINTER=off turns this off.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PREFIX = 'PP_';
const LEGACY_NAME = 'PrintingPress'; // the single queue of earlier versions; removed
const PPD = '/usr/share/ppd/cups-pdf/CUPS-PDF_noopt.ppd';
const STATE_FILE = path.join(__dirname, '..', '.cache', 'virtual-printer.json');

const enabled = () => (process.env.DRIVER_VIRTUAL_PRINTER || 'on').toLowerCase() !== 'off' && process.platform !== 'win32';

// Readable queue name from the page name (e.g. "Photo 4×6 in" -> PP_Photo_4_6_in_1f2a); the last characters of the id keep names unique.
const slug = (text) => String(text || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Page';
const queueFor = (setup) => `${PREFIX}${slug(setup.name)}_${String(setup.id).replace(/[^A-Za-z0-9]/g, '').slice(-4)}`;
const isOurQueue = (name) => name.startsWith(PREFIX) || name === LEGACY_NAME;
// Any queue named PrintingPress* is ours (the one CUPS adds for the network printer, too): never a real printer.
const isPrintingPressName = (name) => String(name || '').startsWith('PrintingPress');

/** True for our queues and for any PDF-writing queue (cups-pdf): those are never real printers. */
const isVirtualQueue = (name, uri) => isOurQueue(name) || isPrintingPressName(name) || String(uri || '').startsWith('cups-pdf:') || String(uri || '').startsWith('printingpress:');

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
}

function queueExists(name) {
  try {
    run('lpstat', ['-p', name]);
    return true;
  } catch {
    return false;
  }
}

function listOurQueues() {
  let out = '';
  try {
    out = run('lpstat', ['-p']);
  } catch {
    return [];
  }
  return out
    .split('\n')
    .map((line) => /^printer\s+(\S+)/.exec(line))
    .filter(Boolean)
    .map((match) => match[1])
    .filter(isOurQueue);
}

function currentDefault() {
  try {
    const match = /system default destination: (\S+)/.exec(run('lpstat', ['-d']));
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// The queue that sends a job to every printer bound to this computer (each on its own setup page).
const ALL_QUEUE = 'PrintingPress';
const ALL_ADDRESS = 'printingpress:/ALL';

/**
 * Makes the queues match the setup pages bound to this computer: one per page, plus the all-printers queue.
 * @param {{ id: string, name: string, isDefault: boolean }[]} setups
 * @returns {{ ok: boolean, message: string }}
 */
function syncVirtualPrinters(setups) {
  if (!enabled()) return { ok: false, message: 'Print queues are off (DRIVER_VIRTUAL_PRINTER=off).' };
  if (!fs.existsSync(PPD)) return { ok: false, message: `Print queues not created: ${PPD} is missing. Install cups-pdf first.` };
  try {
    if (!readState()) {
      const before = currentDefault();
      writeState({ previousDefault: before && !isOurQueue(before) ? before : null });
    }
    // One queue takes every job. The driver routes it: each printer ticked on /conf gets a copy on its own page.
    const wanted = new Map(); // queue name -> { address, description }
    if (setups.length) wanted.set(ALL_QUEUE, { address: ALL_ADDRESS, description: 'PrintingPress' });

    const existing = new Set(listOurQueues());
    for (const name of existing) {
      if (!wanted.has(name)) run('lpadmin', ['-x', name]);
    }
    for (const [name, spec] of wanted) {
      if (!existing.has(name)) {
        run('lpadmin', ['-p', name, '-E', '-v', spec.address, '-P', PPD, '-D', spec.description]);
      } else {
        run('lpadmin', ['-p', name, '-D', spec.description]); // keeps the name shown in the Print dialog up to date
      }
    }
    if (setups.length) run('lpadmin', ['-d', ALL_QUEUE]); // the default printer while the driver runs
    if (!setups.length) return { ok: true, message: 'No printer is ticked with a setup page on this computer, so no print queues.' };
    return { ok: true, message: `PrintingPress is the default printer. ${setups.length} page(s) on this computer.` };
  } catch (err) {
    return { ok: false, message: `Print queues not updated (${String(err.stderr || err.message).trim()}). Add your user to the lpadmin group: sudo usermod -aG lpadmin $USER` };
  }
}

/** Removes every queue this driver made and restores the previous default printer. Safe to call more than once. */
function stopVirtualPrinters() {
  if (!enabled()) return; // when off, this driver never created queues, so it removes none
  const state = readState();
  for (const name of listOurQueues()) {
    try {
      run('lpadmin', ['-x', name]);
    } catch {
      /* already gone */
    }
  }
  if (state && state.previousDefault && queueExists(state.previousDefault)) {
    try {
      run('lpadmin', ['-d', state.previousDefault]);
    } catch {
      /* keep whatever default CUPS chose */
    }
  }
  try {
    fs.rmSync(STATE_FILE, { force: true });
  } catch {
    /* nothing more to do */
  }
}

module.exports = { syncVirtualPrinters, stopVirtualPrinters, isVirtualQueue, queueFor };
