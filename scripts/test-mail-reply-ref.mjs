#!/usr/bin/env node
// B8 回归入口：在隔离的 PocketBase 0.22.48 实例上跑 tests/mail-reply-ref/。
//
// 用法：
//   node scripts/test-mail-reply-ref.mjs [--pb <pocketbase>] [--keep] [--unit-only]
//
//   --pb <path>   指定 PocketBase 0.22.48 二进制；默认取 PB_BINARY、
//                 /tmp/o2-verify-tools/pb/pocketbase、tmp/pocketbase-v0.22.48/ 或 PATH。
//   --keep        保留临时实例目录（数据、hooks 副本、pocketbase.log）便于取证。
//   --unit-only   只跑静态/纯函数契约（不启动 PocketBase）。
//
// 隔离约定：127.0.0.1 随机端口 + os.tmpdir() 临时数据目录；邮件/网关只指向进程内
// 本地收件箱，AI 只指向进程内 mock 端点；不读取 .env，不连接生产。
// 退出码与 node --test 一致（0 = GREEN，非 0 = RED）。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PB_VERSION, pbVersion, resolvePbBinary } from '../tests/mail-reply-ref/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CONTRACT_FILE = path.join(REPO_ROOT, 'tests', 'mail-reply-ref', 'reply-reference-contract.test.mjs');
const INTEGRATION_FILE = path.join(REPO_ROOT, 'tests', 'mail-reply-ref', 'reply-reference.test.mjs');

function readArg(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) return true;
  return value;
}

async function main() {
  const pbArg = readArg('pb');
  const keep = Boolean(readArg('keep'));
  const unitOnly = Boolean(readArg('unit-only'));
  if (pbArg === true) throw new Error('--pb requires the path to the PocketBase 0.22.48 binary');

  const files = unitOnly ? [CONTRACT_FILE] : [CONTRACT_FILE, INTEGRATION_FILE];

  if (!unitOnly) {
    if (typeof pbArg === 'string') process.env.PB_BINARY = path.resolve(pbArg);
    const bin = await resolvePbBinary(typeof pbArg === 'string' ? pbArg : undefined);
    const version = pbVersion(bin);
    if (!version.includes(PB_VERSION)) {
      throw new Error(`expected PocketBase ${PB_VERSION}, got "${version}" (${bin})`);
    }
    process.env.PB_BINARY = bin;
    if (keep) process.env.MAIL_REPLY_REF_KEEP = '1';
    process.stdout.write(`PocketBase: ${bin} (${version})\n`);
  }

  process.stdout.write(`suite: ${files.map((file) => path.relative(REPO_ROOT, file)).join(', ')}\n`);
  process.stdout.write(
    `isolation: 127.0.0.1 random port, temp data dir, local inbox + mock LLM, TZ=Asia/Shanghai${keep ? ' (kept on exit)' : ''}\n\n`,
  );

  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...files], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: 'inherit',
  });

  const exitCode = await new Promise((resolve) => {
    child.once('error', (error) => {
      process.stderr.write(`failed to start node --test: ${error.message}\n`);
      resolve(1);
    });
    child.once('exit', (code, signal) => {
      if (signal) {
        process.stderr.write(`node --test terminated by ${signal}\n`);
        resolve(1);
        return;
      }
      resolve(code === null ? 1 : code);
    });
  });

  process.stdout.write(`\nresult: ${exitCode === 0 ? 'GREEN' : 'RED'} (exit ${exitCode})\n`);
  process.exitCode = exitCode;
}

main().catch((error) => {
  process.stderr.write(`test-mail-reply-ref failed: ${error.message}\n`);
  process.exitCode = 1;
});
