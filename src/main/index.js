'use strict';

// Entry point. The voice overlay's X11 helper (voice-overlay-x11.js) is a
// second copy of the app started with --voice-overlay-x11: it runs only the
// overlay window, never the app itself.

const { HELPER_FLAG, runOverlayHelper } = require('./voice-overlay-x11');

if (process.argv.includes(HELPER_FLAG)) {
  const { handleClosedOutput } = require('./stdio-errors');
  handleClosedOutput(process.stdout);
  handleClosedOutput(process.stderr);
  runOverlayHelper();
} else {
  require('./main');
}
