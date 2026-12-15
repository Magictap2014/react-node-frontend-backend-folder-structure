# Printer driver

Run this on the laptop or PC that has the printers plugged in. It connects **out** to your live server
(frontend + backend), tells the server which printers it can see, and prints test pages the server sends it.
The printers then show on `https://<your-site>/printing-press/conf`.

The laptop starts the connection, so it works behind any home or office Wi-Fi. No port forwarding is needed.

## 1. Set up the live server (once)

In the backend's environment on the server (`backend/.env`):

```
PRINT_MODE=driver
PRINTER_DRIVER_TOKEN=<a long random secret, e.g. output of: openssl rand -hex 32>
```

Restart the backend. The token is the password drivers must present; keep it private.

## 2. Run the driver on the laptop

Copy this `printer/` folder to the laptop. It needs Node.js 18 or newer.

Create a file named `.env` in `printer/` (or set the same variables in your shell):

```
DRIVER_SERVER_URL=https://your-live-domain.com
DRIVER_SOCKET_PATH=/printing-press/socket.io
DRIVER_TOKEN=<the same PRINTER_DRIVER_TOKEN as the server>
DRIVER_ID=office-laptop
```

Then:

- **Windows:** double-click `run-driver.bat`
- **Linux / macOS:** `./run-driver.sh`

The first run installs dependencies. The window should say `Connected to ... as "office-laptop"`.
Leave it running while you want printers available. If the laptop sleeps or the window closes, the printers go offline.
The driver reconnects by itself after a network drop.

### Settings

| Variable           | Required | Meaning                                                                                              |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------- |
| `DRIVER_SERVER_URL`| yes      | Your live site address, e.g. `https://your-live-domain.com` (no trailing path)                       |
| `DRIVER_TOKEN`     | yes      | Must equal `PRINTER_DRIVER_TOKEN` on the server                                                      |
| `DRIVER_SOCKET_PATH` | no     | Default `/socket.io`. If the site is served under `/printing-press`, use `/printing-press/socket.io`  |
| `DRIVER_ID`        | no       | Name shown for this laptop. Default: the computer's hostname. Keep it fixed so saved printers stay valid |

If the server rejects the token, the driver stops and says so. Check `DRIVER_TOKEN` and `DRIVER_ID`.

### Socket.IO names

Every event follows `{namespace}/{room}/{event path}/{in|out}`:

| Part        | Value                        | Meaning                                                              |
| ----------- | ---------------------------- | -------------------------------------------------------------------- |
| namespace   | `/printer-drivers`           | all printer drivers                                                  |
| room        | the `DRIVER_ID`              | one room per laptop; the server sends requests to that room          |
| event path  | `printers/list`, `print/test`| what is asked                                                        |
| direction   | `out`                        | server → driver. The driver's answer comes back as the acknowledgement |

So the server sends `printers/list/out` to the room `office-laptop`, and the driver replies with the printer list.
The names are defined in `lib/events.js` here and `backend/src/printing/driverEvents.js`. Keep the two copies in step.

## Test it on a computer (optional)

Start the driver with the same settings pointing at your server, then open the printer page on the live site.
The laptop's printers should appear with the laptop's `DRIVER_ID` in their id.

## Platform notes

- **Linux / macOS:** printers come from CUPS (`lpstat`, `lpinfo`). Install the `cups` package if it's missing.
  A printer that is found but has no queue yet is listed as "discovered" and can't be test-printed until it is added
  with `lpadmin` (or the CUPS web UI at `http://localhost:631`).
- **Windows:** printers come from PowerShell (`Get-Printer`). Listing works; test printing is not supported yet
  (the server reports this as a clear error).

## Other ways to run it

- **Same network, no live server (`PRINT_MODE=agent`):** `node printer-driver.js` (or `npm run start:lan`) serves the
  printers over HTTP on port `9123`. Set the server's `PRINTER_AGENT_URL` to this device's address. It only works when
  the server can reach the device directly.

## Files

- `connect-driver.js`: the outbound driver that connects to the live server (the default).
- `printer-driver.js`: the LAN-only HTTP driver (`PRINT_MODE=agent`).
- `lib/discovery.js`: finds printers (CUPS / Windows). Copied from `backend/src/printing/printerDiscovery.js`.
- `lib/testPrintJob.js`: validates and sends a test print; shared by both drivers.
- `lib/testPrint.js`, `lib/layout.js`, `lib/paperCatalog.js`: render the test page. Copied from the backend's `printing/` modules.

If the backend's paper sizes or layout rules change, update the matching `lib/` files here too.

## Printing from other programs on this computer

While the driver runs (`run-driver.sh`), programs on the same computer can print a PDF, PNG or JPG on the printer of a saved setup page (`/conf`). The document is fitted into that page's logical print area.

- Address: `http://127.0.0.1:9124` (change with `DRIVER_LOCAL_PORT`). It only accepts connections from this computer and refuses browser requests.
- Endpoint: `POST /print` with JSON `{ "setupId": "<id>", "document": { "name": "label.pdf", "mime": "application/pdf", "data": "<base64>" } }`. `mime` is `application/pdf`, `image/png` or `image/jpeg`.
- Setup id: the `id` of the setup in `GET <server>/printing-press/api/print/setups`. The driver reads the saved page from the server each time. If the server is unreachable, it uses the last copy it saw (`.cache/setups.json`).
- Client: copy `print-client.js` into your program and call `printWithSetup({ setupId, file })`, or run `node print-client.js <setupId> <file>`.

## Print from any device (network printer)

While the driver runs, it offers **PrintingPress** as a network printer on the same Wi-Fi or LAN. Every printer ticked for this computer on `/conf` gets the job, each on its own setup page (its paper size and print area). One ticked printer prints on that page; several print on each. Nothing is installed on the device that prints.

Add it once on each device:

- **Linux and macOS:** it normally appears by itself (network printers, "PrintingPress_<computer>"). Otherwise add it as an IPP printer at `ipp://<this computer's address>:6310/ipp/print`.
- **Windows:** Settings, Printers and scanners, Add device. If it isn't listed, choose "The printer I want isn't listed", then "Add a printer using an IP address", type `http://<this computer's address>:6310/ipp/print` and choose IPP Everywhere.
- **Android:** Settings, Connected devices, Printing. Turn on the default print service. PrintingPress appears in the Print menu of any app on the same Wi-Fi.

Set PrintingPress as the default printer on the computer where the driver runs.

Network and firewall:

- The printer uses TCP port `DRIVER_IPP_PORT` (default 6310). Allow it on the computer running the driver, for the local network only.
- It is found automatically through mDNS (UDP port 5353), which must not be blocked on the local network.
- Only devices on the local network (private addresses) or this computer can send jobs. The printer has no password, so keep it on a trusted network.

Settings: `DRIVER_IPP_PORT` changes the port. The bind list on `/conf` only shows real printers.
