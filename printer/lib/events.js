// Socket.IO naming for printer drivers. Pattern: {namespace}/{room}/{event path}/{in|out}
// Must match backend/src/printing/driverEvents.js.
//
//   namespace   /printer-drivers        one namespace for every printer driver
//   room        <driverId>              one room per laptop; the server joins each driver to a room named after its id
//   event path  printers/list, print/test
//   direction   out = server -> driver (a request), in = driver -> server
//
// Each request is answered through the Socket.IO acknowledgement of the same event.

const NAMESPACE = '/printer-drivers';

const EVENTS = {
  PRINTERS_LIST_OUT: 'printers/list/out',
  PRINT_TEST_OUT: 'print/test/out',
  CAPTURE_SOURCES_OUT: 'capture/sources/out',
  CAPTURE_IMAGE_OUT: 'capture/image/out',
};

module.exports = { NAMESPACE, EVENTS };
