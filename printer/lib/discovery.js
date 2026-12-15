// Lists every printer the host can see: installed queues plus devices discovered on the network or USB.
//
// Linux / macOS: CUPS (lpstat, lpinfo).   Windows: PowerShell (Get-Printer, Get-PrinterPort).
// Each printer is tagged with a connection type:
//   usb      - USB device
//   wifi     - network printer whose IP sits on a Wi-Fi interface of this host
//   lan      - network printer whose IP sits on a wired / other local interface
//   network  - network printer we cannot place on a local interface (e.g. mDNS name)
//   other    - serial / parallel / anything else

const os = require('os');
const { execFile } = require('child_process');
const { isVirtualQueue } = require('./virtualPrinter');

const COMMAND_TIMEOUT_MS = 12000;

function run(cmd, args, timeout = COMMAND_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      // Only a missing binary means "this tool isn't installed". lpstat exits non-zero when there are simply no
      // queues, which is an empty answer, not a missing CUPS.
      if (err && err.code === 'ENOENT') return resolve(null);
      resolve(stdout ? String(stdout) : '');
    });
  });
}

// ---------- IPv4 / subnet helpers ----------

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function netmaskToInt(mask) {
  return ipv4ToInt(mask);
}

function getLocalInterfaces() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const address = ipv4ToInt(entry.address);
      const mask = netmaskToInt(entry.netmask);
      if (address === null || mask === null) continue;
      result.push({ name, address, mask, network: (address & mask) >>> 0 });
    }
  }
  return result;
}

const WIFI_NAME = /^(wl|wlan)|wi-?fi|wireless/i;

function connectionForHost(host, interfaces) {
  const ip = ipv4ToInt(host);
  if (ip === null) return { connection: 'network', interfaceName: null };
  const match = interfaces.find((i) => ((ip & i.mask) >>> 0) === i.network);
  if (!match) return { connection: 'network', interfaceName: null };
  return {
    connection: WIFI_NAME.test(match.name) ? 'wifi' : 'lan',
    interfaceName: match.name,
  };
}

// ---------- URI parsing (CUPS device URIs) ----------

const NETWORK_SCHEMES = new Set(['ipp', 'ipps', 'http', 'https', 'lpd', 'socket', 'beh', 'dnssd', 'smb']);

function hostFromUri(uri) {
  // hp:/net/Model?ip=10.0.0.5  -> 10.0.0.5
  const ipParam = uri.match(/[?&]ip=([0-9.]+)/);
  if (ipParam) return ipParam[1];
  try {
    const url = new URL(uri);
    return url.hostname || null;
  } catch {
    return null;
  }
}

function classifyCupsUri(uri, interfaces) {
  const scheme = (uri.split(':')[0] || '').toLowerCase();
  const lower = uri.toLowerCase();

  // usb://…, hp:/usb/…, and CUPS implicitclass names such as EPSON_PM_520_USB/
  if (scheme === 'usb' || /\/usb(\/|$|\?)/.test(lower) || /_usb\b/.test(lower)) {
    return { connection: 'usb', host: null, interfaceName: null };
  }
  if (NETWORK_SCHEMES.has(scheme) || /\/net(\/|$|\?)/.test(lower) || lower.includes('ip=')) {
    const host = hostFromUri(uri);
    const placed = host && /^\d+\.\d+\.\d+\.\d+$/.test(host) ? connectionForHost(host, interfaces) : { connection: 'network', interfaceName: null };
    return { ...placed, host };
  }
  return { connection: 'other', host: null, interfaceName: null };
}

// ---------- CUPS ----------

async function discoverCups() {
  const warnings = [];
  // Only installed queues are listed: they are the printers actually set up on this machine.
  const [vOut, pOut, dOut] = await Promise.all([run('lpstat', ['-v']), run('lpstat', ['-p']), run('lpstat', ['-d'])]);

  if (vOut === null) {
    warnings.push('CUPS is not installed or lpstat is unavailable. Install the "cups" package to list printers.');
    return { printers: [], warnings, platform: 'cups' };
  }

  const interfaces = getLocalInterfaces();

  const defaultMatch = dOut && dOut.match(/system default destination:\s*(\S+)/);
  const defaultName = defaultMatch ? defaultMatch[1] : null;

  const statusByName = new Map();
  for (const line of (pOut || '').split('\n')) {
    const m = line.match(/^printer\s+(\S+)\s+(.*)$/);
    // "printer NAME is idle.  enabled since ..."  ->  "idle"   |   "printer NAME disabled since ..." -> "disabled"
    if (m) statusByName.set(m[1], m[2].replace(/^is\s+/, '').split(/\.\s|\s+since/)[0].trim());
  }

  const printers = [];
  const seenUris = new Set();

  // Installed queues: "device for NAME: URI". One row per device URI, so a printer is never listed twice.
  for (const line of vOut.split('\n')) {
    const m = line.match(/^device for (.+?):\s*(\S.*)$/);
    if (!m) continue;
    const [, name, uri] = m;
    // The PrintingPress virtual printer is not a real printer: it is never offered for binding.
    if (isVirtualQueue(name, uri.trim())) continue;
    if (seenUris.has(uri.trim())) continue;
    seenUris.add(uri.trim());
    const info = classifyCupsUri(uri.trim(), interfaces);
    printers.push({
      id: `cups:${name}`,
      name,
      connection: info.connection,
      host: info.host,
      interface: info.interfaceName,
      uri: uri.trim(),
      status: statusByName.get(name) || 'unknown',
      isDefault: name === defaultName,
      installed: true,
    });
  }

  return { printers, warnings, platform: 'cups' };
}

// ---------- Windows ----------

async function discoverWindows() {
  const warnings = [];
  const ps = (script) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);

  const [printersJson, portsJson] = await Promise.all([
    ps('Get-Printer | Select-Object Name,PortName,DriverName,PrinterStatus,Default | ConvertTo-Json -Compress'),
    ps('Get-PrinterPort | Select-Object Name,PrinterHostAddress,Description | ConvertTo-Json -Compress'),
  ]);

  if (printersJson === null) {
    warnings.push('PowerShell is unavailable; cannot list Windows printers.');
    return { printers: [], warnings, platform: 'windows' };
  }

  const parse = (text) => {
    if (!text || !text.trim()) return [];
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : [data];
  };

  const interfaces = getLocalInterfaces();
  const ports = new Map();
  try {
    for (const p of parse(portsJson)) ports.set(p.Name, p);
  } catch {
    warnings.push('Could not parse printer port information.');
  }

  const printers = [];
  for (const p of parse(printersJson)) {
    const port = ports.get(p.PortName) || {};
    let connection = 'other';
    let host = port.PrinterHostAddress || null;
    let interfaceName = null;

    if (/^USB/i.test(p.PortName || '')) {
      connection = 'usb';
    } else if (host || /^(IP_|WSD)/i.test(p.PortName || '')) {
      const hostMatch = host || (p.PortName || '').match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] || null;
      host = hostMatch;
      const placed = hostMatch ? connectionForHost(hostMatch, interfaces) : { connection: 'network', interfaceName: null };
      connection = placed.connection;
      interfaceName = placed.interfaceName;
    }

    printers.push({
      id: `win:${p.Name}`,
      name: p.Name,
      connection,
      host,
      interface: interfaceName,
      uri: p.PortName || null,
      status: p.PrinterStatus === 0 ? 'idle' : `status ${p.PrinterStatus}`,
      isDefault: Boolean(p.Default),
      installed: true,
    });
  }

  return { printers, warnings, platform: 'windows' };
}

async function discoverPrinters() {
  const result = process.platform === 'win32' ? await discoverWindows() : await discoverCups();
  // Stable order: installed first, then by connection type, then name.
  const order = { usb: 0, wifi: 1, lan: 2, network: 3, other: 4 };
  result.printers.sort(
    (a, b) =>
      Number(b.installed) - Number(a.installed) ||
      (order[a.connection] ?? 9) - (order[b.connection] ?? 9) ||
      a.name.localeCompare(b.name),
  );
  return result;
}

module.exports = { discoverPrinters, classifyCupsUri, connectionForHost, ipv4ToInt, PLATFORM: process.platform === 'win32' ? 'windows' : 'cups' };
