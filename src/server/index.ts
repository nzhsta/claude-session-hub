import { buildApp } from './app.js';

const port = Number(process.env.PORT) || 4317;
const host = '127.0.0.1';

const built = await buildApp();

try {
  await built.app.listen({ port, host });
  console.log(`\n  Claude 会话中心已启动\n  http://${host}:${port}\n\n  数据目录：${built.dataDir}\n  按 Ctrl+C 停止\n`);
} catch (err) {
  console.error(`启动失败：${(err as Error).message}`);
  await built.close();
  process.exit(1);
}

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await built.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
