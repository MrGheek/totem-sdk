#!/usr/bin/env node
/** Offline smoke for the TTI-009 reference app (no DHT, no native runtime). */
import { runDemo } from './src/app.mjs';

await runDemo({ quiet: true });
console.log('tti-009 smoke: ok');
