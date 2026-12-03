#!/usr/bin/env node
import QRCode from 'qrcode';
import { config } from './config.js';
import { clearAuth, authPathForDisplay } from './store.js';
import { clearAccounts, listAccounts } from './accounts.js';
import { LoginManager, saveToken } from './auth.js';
import { listModels } from './upstream.js';
import { startServer } from './server.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function usage() {
  console.log(`yike2api - 希沃一刻 OpenAI 兼容网关

用法:
  node src/cli.js serve              启动网关（默认 http://127.0.0.1:${config.port}）
  node src/cli.js login              终端扫码登录希沃账号
  node src/cli.js status             查看登录状态
  node src/cli.js models             列出可用模型
  node src/cli.js token <x-auth-token>   手动保存 token
  node src/cli.js logout             清除本地登录态

环境变量:
  PORT=8787                监听端口
  HOST=127.0.0.1           监听地址（局域网使用可设 0.0.0.0）
  YIKE_API_KEY=sk-xxx      给 /v1/* 增加本地 Bearer 鉴权
  YIKE_MODEL=xxx           客户端未传 model 时的默认模型
  YIKE_DATA_DIR=...        数据目录（默认 ./data）
  YIKE_UPSTREAM=...        覆盖上游模型网关地址
`);
}

async function cmdServe() {
  startServer();
}

async function cmdLogin() {
  const manager = new LoginManager();
  console.log('正在获取登录二维码...');
  const view = await manager.start();
  const qrText = await QRCode.toString(view.qrData, { type: 'terminal', small: true });
  console.log('');
  console.log('请用希沃 App / 微信扫码登录（二维码 3 分钟内有效）：');
  console.log(qrText);
  console.log(`二维码链接（可手动打开）：${view.qrData}`);
  console.log('');

  let last = '';
  while (true) {
    const current = manager.view(view.id);
    if (!current) {
      console.error('登录会话丢失');
      process.exit(1);
    }
    if (current.status !== last) {
      last = current.status;
      if (current.status === 'scanned') console.log('已扫码，请在手机上确认...');
      if (current.status === 'verifying') console.log('正在校验登录信息...');
    }
    if (current.status === 'success') {
      console.log(`登录成功：${current.user?.nickName || current.user?.uid || ''}`);
      console.log(`登录态已保存到 ${authPathForDisplay()}`);
      process.exit(0);
    }
    if (current.status === 'expired' || current.status === 'error') {
      console.error(current.message || '登录失败');
      process.exit(1);
    }
    await sleep(1000);
  }
}

async function cmdStatus() {
  const accounts = await listAccounts();
  if (!accounts.length) {
    console.log('账号池为空。运行 `node src/cli.js login` 扫码登录。');
    process.exit(2);
  }
  console.log(`账号池共 ${accounts.length} 个账号：`);
  for (const account of accounts) {
    console.log(`  ${account.nickName || account.uid}  UID ${account.uid}  [${account.status}]  token …${account.tokenTail}`);
  }
}

async function cmdLogout() {
  await clearAuth();
  await clearAccounts();
  console.log('已清除本地账号池。');
}

async function cmdModels() {
  try {
    const models = await listModels({ refresh: true });
    if (!models.data.length) {
      console.log('上游没有返回可用模型。');
      return;
    }
    console.log(`共 ${models.data.length} 个模型：`);
    for (const model of models.data) {
      const owner = model.owned_by ? `  [${model.owned_by}]` : '';
      console.log(`  ${model.id}${owner}`);
    }
  } catch (error) {
    console.error(`获取模型失败：${error.message}`);
    process.exit(1);
  }
}

async function cmdToken(token) {
  if (!token) {
    console.error('用法: node src/cli.js token <x-auth-token>');
    process.exit(1);
  }
  try {
    const user = await saveToken(token, { source: 'manual' });
    console.log(`token 已保存，账号：${user.nickName || user.uid}`);
  } catch (error) {
    console.error(`token 校验失败：${error.message}`);
    process.exit(1);
  }
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case 'serve':
    await cmdServe();
    break;
  case 'login':
    await cmdLogin();
    break;
  case 'status':
    await cmdStatus();
    break;
  case 'models':
    await cmdModels();
    break;
  case 'token':
    await cmdToken(args[0]);
    break;
  case 'logout':
    await cmdLogout();
    break;
  case undefined:
  case 'help':
  case '--help':
  case '-h':
    usage();
    break;
  default:
    console.error(`未知命令: ${command}\n`);
    usage();
    process.exit(1);
}
