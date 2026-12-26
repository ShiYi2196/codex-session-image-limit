import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRelays } from './relay-manager.mjs';

// CLI inspections also load plugins. Only the gateway's own host may bind
// listeners or apply a change explicitly requested on the settings page.
export default async function ImageLimitPlugin(_input, options = {}) {
  const root = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const file = path.join(root, 'codex-session-image-limit', 'routes.json');
  if (!options.summaryRequest && !options.transport?.enabled && !fs.existsSync(file)) return {};
  const ownerFile = path.join(root, 'magpie', 'gateway.json');
  const noticeOwner = () => {
    try {
      const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      if (owner.pid !== process.ppid) return;
    } catch { return; } // The gateway writes its PID shortly after startup.
    clearInterval(timer);
    runRelays(file, options).catch(() => {
      console.error('codex-session-image-limit: could not apply the local relay settings');
    });
  };
  const timer = setInterval(noticeOwner, 500);
  timer.unref();
  noticeOwner();
  return {};
}
