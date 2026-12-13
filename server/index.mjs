/**
 * Astra Score Studio 本地全栈服务入口
 * 默认监听 http://127.0.0.1:4173（可通过 HOST / PORT 环境变量覆盖）
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const app = createApp({ rootDir: ROOT_DIR });
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);

app.server.listen(PORT, HOST, () => {
  const pubCfg = app.configStore.getPublicConfig();
  const sfCount = app.soundFontManager.scanInstalled().length;
  const scoreCount = app.libraryStore.listScores().length;
  console.log(`Astra Score Studio → http://${HOST}:${PORT}`);
  console.log(
    `  AI Provider : OpenAI-Compatible (${pubCfg.baseUrl}) | model=${pubCfg.model} | effort=${pubCfg.reasoningEffort} | mode=${pubCfg.apiMode}`
  );
  console.log(`  Local Assets: ${scoreCount} scores | ${sfCount} soundfonts`);
});

process.on('SIGINT', () => {
  app.server.closeAllConnections?.();
  app.server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  app.server.closeAllConnections?.();
  app.server.close(() => process.exit(0));
});
