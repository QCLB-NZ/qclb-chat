// Loaded explicitly by tests in a disposable child process. Drive the actual
// hourly callback from stdin, without adding a test endpoint to the server.
import { createInterface } from 'node:readline';
let now = Date.now(), hourly;
const interval = globalThis.setInterval;
Date.now = () => now;
globalThis.setInterval = (fn, period, ...args) => {
  if (period === 3600000) hourly = fn;
  return interval(fn, period, ...args);
};
createInterface({ input:process.stdin }).on('line', line => {
  const [action, value] = line.split(' ');
  if (value) now += Number(value);
  if (action === 'sweep') hourly();
  console.log('clock', now);
});
