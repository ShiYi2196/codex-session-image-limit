import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTransport } from './transport.mjs';

// Magpie invokes every exported function in an OpenCode entry module.
export default async function ImageLimitPlugin(_input, options = {}) {
  if (options.transport?.enabled !== true) return {};
  const { port = 3426 } = options.transport;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('codex-session-image-limit: transport.port must be an integer from 1 to 65535');
    return {};
  }
  const configRoot = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const ownerFile = path.join(configRoot, 'magpie', 'gateway.json');
  let timer;
  let portWarning = false;
  const noticeOwner = () => {
    try {
      const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      // A CLI inspection can also load plugins. The gateway's own host alone
      // owns the listener, which closes when that host exits or reloads.
      if (owner.pid !== process.ppid) return;
      startTransport(options.transport);
      clearInterval(timer);
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return;
      if (error.code === 'EADDRINUSE') {
        if (!portWarning) console.error('codex-session-image-limit: transport port busy, retrying');
        portWarning = true;
        return;
      }
      clearInterval(timer);
      console.error('codex-session-image-limit: transport unavailable, check transport.upstream and transport.port');
    }
  };
  timer = setInterval(noticeOwner, 1000);
  timer.unref();
  noticeOwner();
  return {};
}
