import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  root,
  dataDir: process.env.YIKE_DATA_DIR || path.join(root, 'data'),
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 8787),
  apiKey: process.env.YIKE_API_KEY || '',
  defaultModel: process.env.YIKE_MODEL || '',
  upstreamBase:
    process.env.YIKE_UPSTREAM ||
    'https://easywork-ai-server.seewo.com/agent-work-ai/v1/ai',
  identityOrigin: 'https://id.seewo.com',
  serviceOrigin: 'https://edu.seewo.com',
  authAppCode: 'seewo-easywork',
  gatewayAppCode: 'EasiNote5',
};
