#!/usr/bin/env node

import { readFile, stat } from 'node:fs/promises';

const publicRoot = new URL('../apps/web/public/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('asset-manifest.json', publicRoot), 'utf8'));
const budgets = {
  'css/main.css': 110_000,
  // Raised from 65 KB for the .env import review table (#79), then from 70 KB
  // for the confirm modal's reason field, then from 72 KB for the password
  // strength bar, then from 72.2 KB for the dashboard row exit motion;
  // unminified bytes.
  'js/app.js': 73_000,
  // Loaded only on /blog pages.
  'css/learning-hub.css': 20_000,
  'js/learning-hub.js': 10_000,
  // Loaded only on pages with Google ads or analytics.
  'js/privacy-controls.js': 3_000,
  // Loaded only on the policy pages.
  'css/legal.css': 10_000,
  // Loaded only on the sign-in and sign-up pages, account and project members.
  'css/auth.css': 8_000,
  // Loaded on every rendered admin page: sidebar collapse and the wide layout.
  'css/admin-shell.css': 4_000,
  'js/admin-shell.js': 2_500,
  // Loaded only on the admin operations overview and its settings page.
  'css/admin-ops.css': 22_000,
  'js/admin-ops.js': 16_000,
  // Loaded only on the project Environment page (.env import and review).
  'css/environment.css': 3_000,
  'js/environment.js': 14_000,
  // Loaded only on the project overview while lifecycle controls are enabled.
  'js/project-lifecycle.js': 3_000,
  // Loaded only on the deployment detail page (timeline, console, logs).
  'css/deployment-detail.css': 10_000,
};

let failed = false;
for (const [source, limit] of Object.entries(budgets)) {
  const asset = manifest.assets?.[source];
  if (!asset) {
    throw new Error(`Missing manifest entry for ${source}.`);
  }
  const { size } = await stat(new URL(`.${asset}`, publicRoot));
  process.stdout.write(`${source}: ${size} bytes (budget ${limit})\n`);
  if (size > limit) {
    failed = true;
  }
}

if (failed) {
  process.stderr.write('One or more production assets exceed their explicit byte budget.\n');
  process.exit(1);
}
