import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';

export default function service(api) {
  const path = process.env.LARK_CLI_INBOUND_CONFIG || api?.config?.path;
  const { port } = loadConfig(path);
  return {
    mode: 'auto', port,
    pm2: {
      script: 'service/runner.mjs',
      env: {
        LARK_CLI_INBOUND_PORT: String(port),
        ...(process.env.LARK_CLI_BIN !== undefined ? { LARK_CLI_BIN: process.env.LARK_CLI_BIN } : {}),
        ...(path ? { LARK_CLI_INBOUND_CONFIG: resolve(path) } : {}),
      },
    },
  };
}
