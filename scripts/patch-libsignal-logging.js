'use strict';

// libsignal 0.0.14 logs entire session records at info/warn level. Those
// records contain ratchet state and must never reach a managed log service.
// Keep the dependency's useful lifecycle signal without serialising secrets.
const fs = require('fs');
const path = require('path');

const target = path.join(__dirname, '..', 'node_modules', 'libsignal', 'src', 'session_record.js');
if (!fs.existsSync(target)) {
  console.warn('[postinstall] libsignal session logger was not found; nothing to patch.');
  process.exit(0);
}

const original = fs.readFileSync(target, 'utf8');
const replacements = new Map([
  ['console.warn("Session already closed", session);', 'console.warn("Session already closed");'],
  ['console.info("Closing session:", session);', 'console.info("Closing session");'],
  ['console.info("Opening session:", session);', 'console.info("Opening session");'],
  ['console.info("Removing old closed session:", oldestSession);', 'console.info("Removing old closed session");']
]);

let patched = original;
for (const [from, to] of replacements) patched = patched.replaceAll(from, to);

if (patched !== original) {
  fs.writeFileSync(target, patched);
  console.log('[postinstall] Sensitive libsignal session logging removed.');
}
