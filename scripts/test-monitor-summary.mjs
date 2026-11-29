#!/usr/bin/env node
// B12 回归入口：在隔离的 PocketBase 0.22.48 实例上跑 tests/monitor-summary/。
//
// 用法：
//   node scripts/test-monitor-summary.mjs [--pb <pocketbase>] [--keep] [--unit-only]
//
//   --pb <path>   指定 PocketBase 0.22.48 二进制；默认取 /tmp/o2-verify-tools/pb/pocketbase、
//                 tmp/pocketbase-v0.22.48/ 或 PATH。
//   --keep        保留临时实例目录（数据、hooks 副本、pocketbase.log）便于取证。
//   --unit-only   只跑源码级读取形状契约（不启动 PocketBase）。
//
// 隔离约定：127.0.0.1 随机端口 + os.tmpdir() 临时数据目录；邮件/AI 出口关闭；
// 停用 monitor_probe 每分钟 cron（探针写入单独触发，不计入请求延迟）；
// 不读取 .env，不连接生产。退出码与 node --test 一致（0 = GREEN，非 0 = RED）。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PB_VERSION, pbVersion, resolvePbBinary } from '../tests/monitor-summary/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const SHAPE_FILE = path.join(REPO_ROOT, 'tests', 'monitor-summary', 'source-shape.test.mjs');
const INTEGRATION_FILE = path.join(REPO_ROOT, 'tests', 'monitor-summary', 'monitor-summary.test.mjs');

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

  const files = unitOnly ? [SHAPE_FILE] : [SHAPE_FILE, INTEGRATION_FILE];

  if (!unitOnly) {
    if (typeof pbArg === 'string') process.env.PB_BINARY = path.resolve(pbArg);
    const bin = await resolvePbBinary(typeof pbArg === 'string' ? pbArg : undefined);
    const version = pbVersion(bin);
    if (!version.includes(PB_VERSION)) {
      throw new Error(`expected PocketBase ${PB_VERSION}, got "${version}" (${bin})`);
    }
    process.env.PB_BINARY = bin;
    if (keep) process.env.MONITOR_SUMMARY_KEEP = '1';
    process.stdout.write(`PocketBase: ${bin} (${version})\n`);
  }

  process.stdout.write(`suite: ${files.map((file) => path.relative(REPO_ROOT, file)).join(', ')}\n`);
  process.stdout.write(
    `isolation: 127.0.0.1 random port, temp data dir, mail/AI disabled, probe cron off${keep ? ' (kept on exit)' : ''}\n\n`,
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
  if (keep) process.stdout.write('reports hint: B12_PERF lines above are the perf evidence\n');
  process.exit(exitCode);
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});
