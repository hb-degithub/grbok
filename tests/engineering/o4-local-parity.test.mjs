// O4 回归测试 — 本地验收命令与 PocketBase 版本必须与 CI/生产一致
// 计划依据：docs/superpowers/plans/2026-11-28-reader-experience-and-release.md 第 273-289 行。
//
// 覆盖三件事：
//   1) Makefile 的 lint / pre-deploy 真实传播退出码（禁止 `|| echo` 吞掉失败），
//      新增 check / test-auth 目标，失败时 make 必须返回非零；
//   2) docker-compose.local.yml 的 PocketBase 镜像与生产、scripts/build-pb-image.sh
//      同源（默认 pocketbase:0.22.48-hlydwz），并允许 PB_LOCAL_IMAGE 显式覆盖；
//   3) README 写清本地与 CI 命令，以及干净环境的镜像准备方式。
//
// 运行（需要 GNU make、docker compose v2；make 不在 PATH 时可显式指定）：
//   node --test tests/engineering/o4-local-parity.test.mjs
//   MAKE=/usr/bin/make O4_REQUIRE_MAKE=1 node --test tests/engineering/o4-local-parity.test.mjs
//
// 缺失 GNU make 时行为用例默认跳过（静态契约仍执行）；O4_REQUIRE_MAKE=1 时缺失 make 直接失败，
// 便于在“必须验证退出码”的环境里把跳过变成硬门禁。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAKEFILE = path.join(REPO_ROOT, 'Makefile');
const LOCAL_COMPOSE = 'docker-compose.local.yml';
const PROD_COMPOSE = 'docker-compose.yml';
const BUILD_PB_IMAGE = 'scripts/build-pb-image.sh';
const README = 'README.md';

const GATED_TARGETS = ['lint', 'check', 'test-auth', 'pre-deploy'];

// ---------- make 解析 ----------

/** 依次尝试 MAKE 环境变量、make、gmake，仅接受 GNU Make。 */
function resolveGnuMake() {
  const candidates = [process.env.MAKE, 'make', 'gmake'].filter(Boolean);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (result.status === 0 && /GNU Make/i.test(`${result.stdout ?? ''}${result.stderr ?? ''}`)) {
      return candidate;
    }
  }
  return null;
}

const MAKE = resolveGnuMake();
const REQUIRE_MAKE = process.env.O4_REQUIRE_MAKE === '1';
const makeSkipReason = MAKE
  ? false
  : REQUIRE_MAKE
    ? false // 强制模式：让用例真实失败，而不是跳过
    : '未找到 GNU make；如本机已安装请设 MAKE=/path/to/make，或设 O4_REQUIRE_MAKE=1 让缺失变为失败';

function runMake(args, options = {}) {
  assert.ok(MAKE, '本用例需要 GNU make：请安装 make 或设置 MAKE=/path/to/make');
  const result = spawnSync(MAKE, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  return result;
}

// ---------- compose 辅助 ----------

function dockerCompose(args, env = {}) {
  return spawnSync('docker', ['compose', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 120_000,
  });
}

const COMPOSE_AVAILABLE = (() => {
  try {
    return spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();
const composeSkipReason = COMPOSE_AVAILABLE ? false : '未找到 docker compose v2，跳过容器编排校验';

const DOCKER_DAEMON_AVAILABLE = (() => {
  try {
    return spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();

function composeConfigJson(file, env = {}) {
  const result = dockerCompose(['-f', file, 'config', '--format', 'json'], env);
  assert.equal(result.status, 0, `docker compose -f ${file} config 失败:\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

// ---------- Makefile 静态契约 ----------

function readMakefile() {
  return fs.readFileSync(MAKEFILE, 'utf8');
}

/** 取出某个目标（首个冒号且非 `:=` 定义）的 recipe 行（已去掉前导 tab）。 */
function recipeOf(makefile, target) {
  const lines = makefile.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^${target}\\s*:(?!=)`).test(line));
  if (start === -1) return null;
  const recipe = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('\t')) recipe.push(lines[i].slice(1));
    else if (lines[i].trim() === '') continue;
    else break;
  }
  return recipe;
}

test('Makefile: lint 走 npm run lint，且不再用 `|| echo` / stderr 重定向吞掉退出码', () => {
  const recipe = recipeOf(readMakefile(), 'lint');
  assert.ok(recipe && recipe.length > 0, 'Makefile 缺少 lint 目标或 recipe');
  const body = recipe.join('\n');

  assert.match(body, /npm run lint/, `lint 必须执行 npm run lint，实际 recipe:\n${body}`);
  assert.doesNotMatch(body, /\|\|\s*echo/, `lint 不得用 \`|| echo\` 吞掉 ESLint 失败，实际 recipe:\n${body}`);
  assert.doesNotMatch(body, /2>\s*\/dev\/null/, `lint 不得把 ESLint 的 stderr 丢掉，实际 recipe:\n${body}`);
  assert.doesNotMatch(body, /--ext/, `ESLint 9 扁平配置不接受 --ext，lint 不得再传该参数:\n${body}`);
});

test('Makefile: pre-deploy 直接执行 security-check.sh，失败必须冒泡', () => {
  const recipe = recipeOf(readMakefile(), 'pre-deploy');
  assert.ok(recipe && recipe.length > 0, 'Makefile 缺少 pre-deploy 目标或 recipe');
  const body = recipe.join('\n');

  assert.match(body, /bash security-check\.sh/, `pre-deploy 必须直接执行 bash security-check.sh，实际 recipe:\n${body}`);
  assert.doesNotMatch(body, /\|\|\s*echo/, `pre-deploy 不得用 \`|| echo\` 吞掉 security-check 失败，实际 recipe:\n${body}`);
});

test('Makefile: check / test-auth 目标存在、命令与 CI 门禁一致且列入 .PHONY', () => {
  const makefile = readMakefile();
  const phonyLine = makefile.split('\n').find((line) => line.startsWith('.PHONY:'));
  assert.ok(phonyLine, 'Makefile 缺少 .PHONY 声明');
  const phonyTargets = phonyLine.replace('.PHONY:', '').trim().split(/\s+/);

  for (const target of ['check', 'test-auth']) {
    assert.ok(phonyTargets.includes(target), `${target} 必须列入 .PHONY，实际: ${phonyLine}`);
  }

  const checkRecipe = (recipeOf(makefile, 'check') ?? []).join('\n');
  assert.match(checkRecipe, /npm run check/, `check 必须执行 npm run check，实际:\n${checkRecipe}`);
  assert.match(checkRecipe, /ALLOW_LOCALHOST_SITE=1/, `本地 check 需设 ALLOW_LOCALHOST_SITE=1 跳过生产 site 护栏，实际:\n${checkRecipe}`);

  const authRecipe = (recipeOf(makefile, 'test-auth') ?? []).join('\n');
  assert.match(authRecipe, /npm run test:admin-auth/, `test-auth 必须跑前端认证契约测试，实际:\n${authRecipe}`);
  assert.match(authRecipe, /cd admin-auth && npm test/, `test-auth 必须跑 admin-auth 的 npm test，实际:\n${authRecipe}`);
});

test('make -n: dry-run 只打印真实命令，不出现吞码兜底', { skip: makeSkipReason }, () => {
  const result = runMake(['-n', '-f', MAKEFILE, ...GATED_TARGETS]);
  assert.equal(result.status, 0, `make -n 失败:\n${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}${result.stderr}`;

  assert.doesNotMatch(output, /\|\|\s*echo/, `make -n 仍出现 \`|| echo\` 兜底:\n${output}`);
  for (const expected of [
    'npm run lint',
    'ALLOW_LOCALHOST_SITE=1 npm run check',
    'npm run test:admin-auth',
    'cd admin-auth && npm test',
    'bash security-check.sh',
  ]) {
    assert.ok(output.includes(expected), `make -n 输出缺少期望命令 \`${expected}\`:\n${output}`);
  }
});

// ---------- Makefile 行为：真实退出码 ----------

/**
 * 用真实 Makefile + 桩依赖建立沙箱：
 *   astro/package.json        提供 lint / check / test:admin-auth 脚本（可分别置为失败）
 *   astro/node_modules/.bin/eslint  RED 阶段旧配方（npx eslint）也能被本地触发而不联网
 *   admin-auth/package.json   提供 npm test 脚本（可置为失败）
 *   security-check.sh         以指定退出码退出
 * make 用 -f 指向仓库真实 Makefile，但 recipe 的相对路径在沙箱内解析，
 * 因此断言的是“当前 Makefile 语义”，不是复制品。
 */
function createMakeSandbox({ failingAstroScripts = [], failingAdminAuth = false, securityCheckExit = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'o4-make-sandbox-'));

  const astroDir = path.join(dir, 'astro');
  fs.mkdirSync(path.join(astroDir, 'src'), { recursive: true });
  const astroScripts = {};
  for (const name of ['lint', 'check', 'test:admin-auth']) {
    const code = failingAstroScripts.includes(name) ? 7 : 0;
    astroScripts[name] = `node -e "process.exit(${code})"`;
  }
  fs.writeFileSync(
    path.join(astroDir, 'package.json'),
    `${JSON.stringify({ name: 'o4-sandbox-astro', version: '0.0.0', private: true, scripts: astroScripts }, null, 2)}\n`,
  );

  const binDir = path.join(astroDir, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'eslint'),
    `#!/bin/sh\n# O4 沙箱 eslint 桩：只按预期退出码退出\nexit ${failingAstroScripts.includes('lint') ? 7 : 0}\n`,
    { mode: 0o755 },
  );

  const adminAuthDir = path.join(dir, 'admin-auth');
  fs.mkdirSync(adminAuthDir, { recursive: true });
  fs.writeFileSync(
    path.join(adminAuthDir, 'package.json'),
    `${JSON.stringify({
      name: 'o4-sandbox-admin-auth',
      version: '0.0.0',
      private: true,
      scripts: { test: `node -e "process.exit(${failingAdminAuth ? 9 : 0})"` },
    }, null, 2)}\n`,
  );

  fs.writeFileSync(
    path.join(dir, 'security-check.sh'),
    `#!/bin/sh\necho "sandbox security-check.sh exit=${securityCheckExit}"\nexit ${securityCheckExit}\n`,
    { mode: 0o755 },
  );

  return dir;
}

function withMakeSandbox(sandboxOptions, target) {
  const dir = createMakeSandbox(sandboxOptions);
  try {
    return runMake(['-f', MAKEFILE, target], { cwd: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FAILURE_CASES = [
  { target: 'lint', sandbox: { failingAstroScripts: ['lint'] }, reason: 'ESLint 报错' },
  { target: 'check', sandbox: { failingAstroScripts: ['check'] }, reason: 'astro check 报错' },
  { target: 'test-auth', sandbox: { failingAstroScripts: ['test:admin-auth'] }, reason: '前端认证契约测试失败' },
  { target: 'test-auth', sandbox: { failingAdminAuth: true }, reason: 'admin-auth npm test 失败' },
  { target: 'pre-deploy', sandbox: { securityCheckExit: 1 }, reason: 'security-check.sh 失败' },
];

for (const { target, sandbox, reason } of FAILURE_CASES) {
  test(`make ${target}: ${reason}时 make 返回非零`, { skip: makeSkipReason }, () => {
    const result = withMakeSandbox(sandbox, target);
    assert.notEqual(
      result.status,
      0,
      `make ${target} 吞掉了失败（退出码 ${result.status}），stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  });
}

const SUCCESS_CASES = [
  { target: 'lint', sandbox: {} },
  { target: 'check', sandbox: {} },
  { target: 'test-auth', sandbox: {} },
  { target: 'pre-deploy', sandbox: {} },
];

for (const { target, sandbox } of SUCCESS_CASES) {
  test(`make ${target}: 依赖全部通过时返回 0（防止“永远失败”的假门禁）`, { skip: makeSkipReason }, () => {
    const result = withMakeSandbox(sandbox, target);
    assert.equal(result.status, 0, `make ${target} 在依赖通过时仍失败，stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });
}

test('make help: 列出新增的 check / test-auth 本地门禁命令', { skip: makeSkipReason }, () => {
  const result = runMake(['-f', MAKEFILE, 'help']);
  assert.equal(result.status, 0, `make help 失败:\n${result.stdout}\n${result.stderr}`);
  for (const expected of ['make check', 'make test-auth', 'make lint', 'make pre-deploy']) {
    assert.ok(result.stdout.includes(expected), `make help 未列出 \`${expected}\`:\n${result.stdout}`);
  }
});

// ---------- 本地 compose 与生产镜像同源 ----------

test('docker compose -f docker-compose.local.yml config -q 校验通过', { skip: composeSkipReason }, () => {
  const result = dockerCompose(['-f', LOCAL_COMPOSE, 'config', '-q']);
  assert.equal(result.status, 0, `docker compose config -q 失败:\n${result.stdout}\n${result.stderr}`);
});

/** 从构建脚本解析默认版本与 tag 模板，保证“版本源”唯一。 */
function buildScriptDefaultImage() {
  const source = fs.readFileSync(path.join(REPO_ROOT, BUILD_PB_IMAGE), 'utf8');
  const versionMatch = source.match(/VER="\$\{1:-(\d+\.\d+\.\d+)\}"/);
  assert.ok(versionMatch, `${BUILD_PB_IMAGE} 未找到默认版本定义 VER="\${1:-x.y.z}"`);
  assert.ok(/TAG="pocketbase:\$\{VER\}-hlydwz"/.test(source), `${BUILD_PB_IMAGE} 未找到 tag 模板 TAG="pocketbase:\${VER}-hlydwz"`);
  return `pocketbase:${versionMatch[1]}-hlydwz`;
}

test('本地 PocketBase 镜像与生产 compose、scripts/build-pb-image.sh 同源', { skip: composeSkipReason }, () => {
  const localImage = composeConfigJson(LOCAL_COMPOSE).services.pocketbase.image;
  const prodImage = composeConfigJson(PROD_COMPOSE).services.pocketbase.image;
  const scriptImage = buildScriptDefaultImage();

  assert.equal(localImage, prodImage, `本地 compose PB 镜像 (${localImage}) 必须等于生产 compose (${prodImage})`);
  assert.equal(localImage, scriptImage, `PB 镜像 tag (${localImage}) 必须与构建脚本默认版本 (${scriptImage}) 同源`);
  assert.match(localImage, /^pocketbase:\d+\.\d+\.\d+-hlydwz$/, `PB 镜像应为自建安全补丁线，实际: ${localImage}`);
  assert.doesNotMatch(localImage, /ghcr\.io\/muchobien/, `本地不得再漂移到 muchobien 镜像线（最高 0.22.32，缺安全修复），实际: ${localImage}`);
});

test('PB_LOCAL_IMAGE 可显式覆盖本地 PB 镜像（用于显式测试旧版）', { skip: composeSkipReason }, () => {
  const overrideImage = 'pocketbase:0.22.21-legacy-override';
  const image = composeConfigJson(LOCAL_COMPOSE, { PB_LOCAL_IMAGE: overrideImage }).services.pocketbase.image;
  assert.equal(image, overrideImage, `PB_LOCAL_IMAGE 覆盖未生效，实际镜像: ${image}`);
});

test('已构建本地 PB 镜像时，容器内实际版本必须等于 tag 版本', (t) => {
  if (!DOCKER_DAEMON_AVAILABLE) return t.skip('Docker daemon 不可用，跳过容器版本断言');

  let image;
  try {
    image = buildScriptDefaultImage();
  } catch {
    return t.skip(`无法从 ${BUILD_PB_IMAGE} 解析默认镜像，容器版本断言跳过`);
  }

  if (spawnSync('docker', ['image', 'inspect', image], { encoding: 'utf8', timeout: 30_000 }).status !== 0) {
    return t.skip(`本地未构建 ${image}；先运行 bash scripts/build-pb-image.sh 0.22.48`);
  }

  const expectedVersion = image.match(/^pocketbase:(\d+\.\d+\.\d+)-hlydwz$/)?.[1];
  assert.ok(expectedVersion, `无法从镜像 tag 解析版本: ${image}`);

  const result = spawnSync('docker', ['run', '--rm', '--entrypoint', 'pocketbase', image, '--version'], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(result.status, 0, `容器启动失败（${image}）:\n${result.stdout}\n${result.stderr}`);
  const reportedVersion = `${result.stdout}${result.stderr}`.match(/\d+\.\d+\.\d+/)?.[0];
  assert.equal(reportedVersion, expectedVersion, `镜像 ${image} 实际版本 ${reportedVersion} 与 tag 期望 ${expectedVersion} 不一致`);
});

// ---------- 文档 ----------

test('README 记录本地/CI 对齐命令与干净环境 PB 镜像准备方式', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, README), 'utf8');
  for (const needle of [
    'make lint',
    'make check',
    'make test-auth',
    'make pre-deploy',
    'PB_LOCAL_IMAGE',
    'scripts/build-pb-image.sh',
    'blog_pb_data_local',
    'docker compose -f docker-compose.local.yml config',
    '0.22.48-hlydwz',
  ]) {
    assert.ok(readme.includes(needle), `README 缺少本地/CI 命令说明片段: \`${needle}\``);
  }
});

test('迁移验证文档要求使用生产同源镜像（不再指向 muchobien 0.22.21）', () => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'migration-validation.md'), 'utf8');
  assert.ok(doc.includes('0.22.48-hlydwz'), 'docs/migration-validation.md 未写明生产同源镜像 pocketbase:0.22.48-hlydwz');
  assert.ok(
    doc.includes('POCKETBASE_IMAGE=pocketbase:0.22.48-hlydwz'),
    'docs/migration-validation.md 的验证命令必须显式传入生产同源镜像',
  );
});
