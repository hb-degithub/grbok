#!/usr/bin/env node
// 冒烟测试专用的 curl 替身（O3）。
//
// 目的：在没有真实生产站点的机器上，精确复现「部署后冒烟会看到什么」：
//   - 指定 URL 的 HTTP 状态码、响应头、响应体（失败时还能看到错误页/空壳页）；
//   - curl 自身失败（连接拒绝 = 状态码 000）与「完全没有输出」两种传输层异常；
//   - 每次调用的完整 argv，用来证明冒烟只发 GET、只打本机回环、不带写入参数。
//
// 契约由环境变量驱动：
//   SMOKE_STUB_MANIFEST  JSON 清单（见下方 loadManifest）
//   SMOKE_STUB_LOG       每次调用的 JSONL 记录（可选）
//
// 清单格式：
// {
//   "routes": [
//     { "url": "http://127.0.0.1:4321/", "status": 200,
//       "bodyFile": "/abs/home.html", "contentType": "text/html; charset=utf-8" },
//     { "url": "http://127.0.0.1:18080/api/search?q=", "status": 500,
//       "bodyFile": "/abs/search-error.json", "exitCode": 0 },
//     { "url": "...", "silent": true }            // 完全不输出（模拟 curl 被替换/坏掉）
//   ],
//   "fallback": { "status": 404, "bodyFile": "...", "contentType": "text/html" }
// }
//
// 说明：这不是通用 curl 实现，只覆盖 deploy-ssr.sh 冒烟函数实际用到的参数。

import fs from 'node:fs';

function fail(message) {
  process.stderr.write(`curl-stub: ${message}\n`);
  process.exit(96);
}

function loadManifest(file) {
  if (!file) fail('缺少 SMOKE_STUB_MANIFEST');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`无法读取清单 ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const argv = process.argv.slice(2);
let output = null;
let writeOut = null;
let dumpHeader = null;
let url = null;

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  switch (arg) {
    case '--output':
    case '-o':
      output = argv[++index];
      break;
    case '--write-out':
    case '-w':
      writeOut = argv[++index];
      break;
    case '--dump-header':
    case '-D':
      dumpHeader = argv[++index];
      break;
    case '--max-time':
    case '-m':
    case '--connect-timeout':
      index += 1;
      break;
    case '--retry':
      index += 1;
      break;
    default:
      if (!arg.startsWith('-')) url = arg;
  }
}

if (!url) fail('没有解析到 URL');
if (/^(POST|PUT|PATCH|DELETE)$/i.test(url)) fail('URL 不应包含方法');

const manifest = loadManifest(process.env.SMOKE_STUB_MANIFEST);
const route =
  (manifest.routes || []).find((candidate) => candidate.url === url) ||
  manifest.fallback || { status: 404, contentType: 'text/plain; charset=utf-8', bodyFile: null };

if (manifest.log !== false) {
  const record = { argv, url, status: route.silent ? null : route.status ?? 0 };
  if (process.env.SMOKE_STUB_LOG) {
    fs.appendFileSync(process.env.SMOKE_STUB_LOG, `${JSON.stringify(record)}\n`);
  }
}

if (route.silent) {
  // 与「curl 存在但不输出任何东西」一致：exit 0、无 stdout、无文件。
  process.exit(0);
}

const status = Number.isInteger(route.status) ? route.status : 200;
const contentType = route.contentType ?? 'text/html; charset=utf-8';
const body = route.bodyFile ? fs.readFileSync(route.bodyFile) : Buffer.from('');

if (dumpHeader) {
  const headers = [
    `HTTP/1.1 ${status} ${status === 200 ? 'OK' : 'Error'}`,
    `content-type: ${contentType}`,
    `content-length: ${body.length}`,
    'server: curl-stub',
    '',
    '',
  ].join('\r\n');
  fs.writeFileSync(dumpHeader, headers);
}

if (output && output !== '/dev/null') {
  fs.writeFileSync(output, body);
}

if (writeOut) {
  process.stdout.write(writeOut.replaceAll('%{http_code}', String(status)));
}

process.exit(Number.isInteger(route.exitCode) ? route.exitCode : 0);
