// O1 回归测试：自动发布制品路径对齐与串行切换
//
// 覆盖计划 O1（docs/superpowers/plans/2026-11-28-reader-experience-and-release.md
// 第 60-75 行）要求的行为：
//   1. deploy job 用 concurrency group 串行化生产发布（cancel-in-progress: false）。
//   2. RELEASE_ID = 12 位 SHA + run id + attempt，并驱动唯一制品名。
//   3. runner 侧打包产出的 .tar.gz 与 .sha256，被上传到远端
//      ${DEPLOY_TMP_ROOT}/blog-deploy-${RELEASE_ID}（700），远端校验与解包用的是
//      同一个绝对路径；远端脚本里不出现 runner 侧路径（${{ runner.temp }}）。
//   4. 制品 / 校验和被破坏时，在触碰生产目录之前非零退出。
//   5. 退出 trap 只清理本次发布目录，不动并发的其他发布目录。
//   6. flock 串行化：锁被占用时等待，等待超时/不生効时快速失败且不碰生产。
//   7. 发布过程中临时目录权限为 700，且冒烟地址兼容 .env.ssr 的 HOST=。
//
// 这些用例不是“字符串存在性”断言：workflow 里的 shell 片段会被提取出来、
// 在假的远端根目录 + 假 systemctl/curl/docker 下真实执行，scripts/deploy-ssr.sh
// 也是真实执行（仅把 DEPLOY_ROOT / DEPLOY_TMP_ROOT / 锁文件重定向到临时目录），
// 断言的是文件系统与退出码行为。不触达真实生产机、不发起真实网络请求。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '../..');
const WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'test.yml');
const DEPLOY_SCRIPT_PATH = path.join(ROOT, 'scripts', 'deploy-ssr.sh');
const REAL_RSYNC = execFileSync('bash', ['-c', 'command -v rsync'], { encoding: 'utf8' }).trim();

// 主机指纹 secret 的测试替身（内容本身不重要，重要的是「上传必须用它并强制校验」）。
const KNOWN_HOSTS_SECRET =
  'example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIStubKnownHostsForO1Release';

// ─────────────────────────────────────────────────────────────────────────────
// 极简 YAML 提取器：只为从 test.yml 取出 deploy job 的 concurrency 与 steps
// （含 run / with / env 内容），不引入新依赖。不做通用 YAML 解析。
// ─────────────────────────────────────────────────────────────────────────────

function extractJob(text, jobId) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^ {2}${jobId}:\\s*$`).test(line));
  assert.notEqual(start, -1, `workflow 中找不到 job: ${jobId}`);
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      block.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= 2) break; // 下一个 job / 顶层键
    block.push(line);
  }
  return block;
}

function yamlScalar(raw) {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function readBlockScalar(lines, startIdx, parentIndent) {
  const collected = [];
  let i = startIdx;
  let contentIndent = null;
  for (; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      collected.push('');
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= parentIndent) break;
    if (contentIndent === null) contentIndent = indent;
    collected.push(line.slice(Math.min(contentIndent, indent)));
  }
  while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop();
  return [collected.join('\n') + '\n', i];
}

function parseIndentedMap(lines, startIdx, indent) {
  const map = {};
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const currentIndent = line.length - line.trimStart().length;
    if (currentIndent < indent) break;
    if (currentIndent > indent) {
      i += 1;
      continue;
    }
    const match = line.slice(indent).match(/^([^\s:][^:]*):(?:\s+(.*))?$/);
    if (!match) {
      i += 1;
      continue;
    }
    const key = match[1].trim();
    const rest = (match[2] ?? '').trim();
    if (rest.startsWith('|') || rest.startsWith('>')) {
      const [text, next] = readBlockScalar(lines, i + 1, indent);
      map[key] = text;
      i = next;
      continue;
    }
    if (rest === '') {
      const [child, next] = parseIndentedMap(lines, i + 1, indent + 2);
      map[key] = child;
      i = next;
      continue;
    }
    map[key] = yamlScalar(rest);
    i += 1;
  }
  return [map, i];
}

function extractSteps(jobBlock) {
  const steps = [];
  let current = null;
  for (const line of jobBlock) {
    if (/^ {6}- /.test(line)) {
      if (current) steps.push(current);
      // 把 "- name: x" 归一化为步内键（缩进 8）便于统一解析
      current = ['        ' + line.trim().slice(2)];
      continue;
    }
    if (current) current.push(line);
  }
  if (current) steps.push(current);
  return steps.map((lines) => parseIndentedMap(lines, 0, 8)[0]);
}

function findStep(steps, name) {
  const step = steps.find((candidate) => candidate.name === name);
  assert.ok(step, `deploy job 缺少步骤「${name}」，实际步骤：${steps.map((s) => s.name).join(', ')}`);
  return step;
}

function stepScript(step) {
  const script = step.run ?? step.with?.script;
  assert.equal(typeof script, 'string', `步骤「${step.name}」没有可执行的 run/script`);
  return script;
}

// ─────────────────────────────────────────────────────────────────────────────
// 执行辅助
// ─────────────────────────────────────────────────────────────────────────────

function runShell(script, { env, cwd = ROOT, timeout = 90_000 } = {}) {
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  };
}

// 远端步骤由生产机登录 shell 执行，可能是 dash；用 POSIX shell 再跑一遍，
// 防止后续把 bashism（pipefail/数组/[[ ]]）写进远端脚本。
const POSIX_SHELL = execFileSync('bash', ['-c', 'command -v dash || command -v sh'], {
  encoding: 'utf8',
}).trim();

function runPosixShell(script, { env, cwd = ROOT, timeout = 90_000 } = {}) {
  const result = spawnSync(POSIX_SHELL, ['-eu', '-c', script], {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 脚本的登记行不包含在内容哈希里，避免“把哈希写回自身”的循环依赖。
// CI 与生产机必须对同一份规范化内容计算该值。
function deployScriptContentHash(scriptText) {
  return crypto
    .createHash('sha256')
    .update(scriptText.split('\n').filter((line) => !/^DEPLOY_SCRIPT_SHA256="[a-f0-9]{64}"$/.test(line)).join('\n'))
    .digest('hex');
}

function snapshotTree(dir) {
  const snapshot = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        snapshot[path.relative(dir, full) + '/'] = 'dir';
        walk(full);
      } else if (entry.isSoftLink?.()) {
        snapshot[path.relative(dir, full)] = 'link';
      } else {
        snapshot[path.relative(dir, full)] = sha256File(full);
      }
    }
  };
  walk(dir);
  return snapshot;
}

function writeExecutable(file, content) {
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
}

function writeStubs(binDir, { realRsync }) {
  writeExecutable(
    path.join(binDir, 'systemctl'),
    `#!/usr/bin/env bash
case "\${1:-}" in
  show) printf '%s\\n' "\${O1_SYSTEMD_ENV-}" ;;
  is-active) echo active ;;
  status) echo "stub systemctl status" ;;
  restart) printf 'restart\\n' >> "\${O1_SYSTEMD_LOG:-/dev/null}" ;;
  *) : ;;
esac
exit 0
`,
  );
  writeExecutable(
    path.join(binDir, 'curl'),
    `#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >> "\${O1_CURL_LOG:-/dev/null}"
exit 0
`,
  );
  writeExecutable(
    path.join(binDir, 'docker'),
    `#!/usr/bin/env bash
# 假生产机上没有运行中的容器：deploy-ssr.sh 应告警跳过 ESA 清理而不是失败
exit 1
`,
  );
  // 部署脚本第 4 步的 `sleep 4` 会把 flock 等待耗时一起算进“部署总耗时”，
  // 让「持锁时确实等待了」的断言变成永远成立的空断言。测试替身让它立即返回，
  // 并记录调用时刻，用来证明 deploy 是在锁释放之后才走到这一步的。
  writeExecutable(
    path.join(binDir, 'sleep'),
    `#!/usr/bin/env bash
printf 'sleep %s %s\\n' "$*" "$(date +%s%3N)" >> "\${O1_SLEEP_LOG:-/dev/null}"
exit 0
`,
  );
  writeExecutable(
    path.join(binDir, 'rsync'),
    `#!/usr/bin/env bash
if [ -n "\${O1_RSYNC_PROBE:-}" ]; then
  mode=$(stat -c '%a' "\${O1_RSYNC_PROBE}" 2>/dev/null || echo missing)
  printf 'probe-mode=%s\\n' "$mode" >> "\${O1_RSYNC_LOG:-/dev/null}"
fi
exec "${realRsync}" "$@"
`,
  );
  writeExecutable(
    path.join(binDir, 'ssh'),
    `#!/usr/bin/env bash
printf 'ssh %s\\n' "$*" >> "\${O1_SSH_LOG:-/dev/null}"
for arg in "$@"; do
  case "$arg" in
    UserKnownHostsFile=*)
      candidate="\${arg#UserKnownHostsFile=}"
      if [ -f "$candidate" ]; then
        cp "$candidate" "\${O1_KNOWN_HOSTS_SNAPSHOT:-/dev/null}"
      fi
      ;;
  esac
done
# 上传步骤的远端命令是最后一个参数；测试里路径已被重定向到假远端根目录
remote_cmd="\${*: -1}"
exec bash -c "$remote_cmd"
`,
  );
  writeExecutable(
    path.join(binDir, 'scp'),
    `#!/usr/bin/env bash
printf 'scp %s\\n' "$*" >> "\${O1_SSH_LOG:-/dev/null}"
target="\${*: -1}"
dir="\${target#*:}"
[ -n "$dir" ] && [ "$dir" != "$target" ] || { echo "scp stub: target 缺少 user@host:path" >&2; exit 1; }
mkdir -p "$dir"
for arg in "$@"; do
  case "$arg" in
    -*) continue ;;
  esac
  case "$(basename "$arg")" in
    dist_pkg-*) cp -f "$arg" "$dir/" ;;
  esac
done
`,
  );
}

// 「生产机没有 flock」的精确复现：构造一个只包含部署脚本所需真实命令的 PATH，
// 唯独不含 flock。不使用任何生产环境可放宽的开关（例如 DEPLOY_SKIP_LOCK），
// 生产默认行为因此无法被测试替身绕过。
const FLOCKLESS_COMMANDS = [
  'bash',
  'mkdir',
  'chmod',
  'rm',
  'mktemp',
  'sha256sum',
  'dirname',
  'basename',
  'tar',
  'gzip',
  'ls',
  'id',
  'chown',
  'systemctl',
  'sleep',
  'date',
  'curl',
  'grep',
  'sed',
  'tr',
  'tail',
  'head',
  'docker',
  'printenv',
  'stat',
];

function buildFlocklessPath(baseDir, stubDir) {
  const dir = path.join(baseDir, 'flockless-bin');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of FLOCKLESS_COMMANDS) {
    if (fs.existsSync(path.join(stubDir, name))) continue; // 有测试替身时优先用替身
    const resolved = execFileSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
    assert.ok(resolved, `测试宿主机缺少命令 ${name}，无法构造 flockless PATH`);
    fs.symlinkSync(resolved, path.join(dir, name));
  }
  for (const stub of fs.readdirSync(stubDir)) {
    fs.symlinkSync(path.join(stubDir, stub), path.join(dir, stub));
  }
  assert.equal(fs.existsSync(path.join(dir, 'flock')), false, 'flockless PATH 不应包含 flock');
  return dir;
}

function createHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'o1-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remoteRoot = path.join(root, 'remote-tmp');
  const prodCurrent = path.join(root, 'opt', 'hlydwz-blog', 'current');
  const binDir = path.join(root, 'bin');
  const logs = path.join(root, 'logs');
  fs.mkdirSync(remoteRoot, { recursive: true });
  fs.mkdirSync(path.join(prodCurrent, 'astro', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(prodCurrent, 'dist', 'client'), { recursive: true });
  fs.mkdirSync(path.join(prodCurrent, 'dist', 'server'), { recursive: true });
  fs.mkdirSync(path.join(prodCurrent, 'scripts'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });

  fs.writeFileSync(path.join(prodCurrent, 'astro', 'dist', 'legacy-astro.txt'), 'legacy-astro');
  fs.writeFileSync(path.join(prodCurrent, 'dist', 'client', 'legacy-client.txt'), 'legacy-client');
  fs.writeFileSync(path.join(prodCurrent, 'dist', 'server', 'legacy-server.txt'), 'legacy-server');
  // 生产 unit 的 Environment 里没有 HOST 时，脚本必须回落到 .env.ssr
  fs.writeFileSync(path.join(prodCurrent, '.env.ssr'), 'HOST=10.99.0.7\nPORT=4321\n');

  const installedScript = path.join(prodCurrent, 'scripts', 'deploy-ssr.sh');
  fs.copyFileSync(DEPLOY_SCRIPT_PATH, installedScript);
  fs.chmodSync(installedScript, 0o755);

  writeStubs(binDir, { realRsync: REAL_RSYNC });

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    DEPLOY_ROOT: prodCurrent,
    DEPLOY_TMP_ROOT: remoteRoot,
    DEPLOY_LOCK_FILE: path.join(root, 'blog-deploy.lock'),
    O1_SYSTEMD_ENV: '',
    O1_SYSTEMD_LOG: path.join(logs, 'systemctl.log'),
    O1_CURL_LOG: path.join(logs, 'curl.log'),
    O1_RSYNC_LOG: path.join(logs, 'rsync.log'),
    O1_SSH_LOG: path.join(logs, 'ssh.log'),
    O1_KNOWN_HOSTS_SNAPSHOT: path.join(logs, 'known-hosts.snapshot'),
    O1_SLEEP_LOG: path.join(logs, 'sleep.log'),
  };

  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const jobBlock = extractJob(workflow, 'deploy');
  const steps = extractSteps(jobBlock);

  return { root, remoteRoot, prodCurrent, binDir, logs, env, jobBlock, steps, installedScript };
}

function jobConcurrency(jobBlock) {
  const index = jobBlock.findIndex((line) => /^ {4}concurrency:\s*$/.test(line));
  assert.notEqual(index, -1, 'deploy job 缺少 job 级 concurrency');
  const [value] = parseIndentedMap(jobBlock, index + 1, 6);
  return value;
}

function packArtifact({ releaseId, outDir, clientFiles = { 'asset.txt': 'asset' }, serverFiles = { 'entry.mjs': 'entry' } }) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'o1-dist-'));
  fs.mkdirSync(path.join(src, 'client'), { recursive: true });
  fs.mkdirSync(path.join(src, 'server'), { recursive: true });
  for (const [name, content] of Object.entries(clientFiles)) {
    fs.writeFileSync(path.join(src, 'client', name), content);
  }
  for (const [name, content] of Object.entries(serverFiles)) {
    fs.writeFileSync(path.join(src, 'server', name), content);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const tarName = `dist_pkg-${releaseId}.tar.gz`;
  const tarPath = path.join(outDir, tarName);
  const tarResult = spawnSync('tar', ['-czf', tarPath, '-C', src, 'client', 'server'], { encoding: 'utf8' });
  assert.equal(tarResult.status, 0, `构造测试制品失败: ${tarResult.stderr}`);
  const hash = sha256File(tarPath);
  const shaPath = `${tarPath}.sha256`;
  fs.writeFileSync(shaPath, `${hash}  ${tarName}\n`);
  return { tarName, tarPath, shaPath, hash };
}

function placeArtifact(remoteRoot, releaseId, artifact) {
  const dir = path.join(remoteRoot, `blog-deploy-${releaseId}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700);
  fs.copyFileSync(artifact.tarPath, path.join(dir, artifact.tarName));
  fs.copyFileSync(artifact.shaPath, path.join(dir, `${artifact.tarName}.sha256`));
  return dir;
}

async function waitFor(predicate, { timeout = 10_000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

function startLockHolder(lockFile, seconds) {
  // detached + 进程组，保证清理时把 flock 派生的 sleep 一起杀掉，不留悬挂子进程
  return spawn('flock', ['-x', lockFile, '-c', `sleep ${seconds}`], {
    stdio: 'ignore',
    detached: true,
  });
}

function stopLockHolder(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function waitChildExit(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once('exit', (code) => resolve(code));
  });
}

// 条件等待「锁确实已被另一个进程持有」，替代固定 sleep(300)。
// 固定等待既可能不够（进程还没抢到锁 → 断言变成无锁也通过），
// 也可能白等；这里用 flock -n 探测：只有拿不到锁才证明持有者已就位。
async function waitForLockHeld(lockFile, { timeout = 5_000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const probe = spawnSync('flock', ['-n', '-x', lockFile, '-c', 'true'], {
      stdio: 'ignore',
    });
    if (probe.status !== 0) return; // 探测拿不到锁 = 持有者已持锁
    if (Date.now() > deadline) throw new Error(`锁 ${lockFile} 在超时内没有被持有`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 用例
// ─────────────────────────────────────────────────────────────────────────────

test('deploy job 用 concurrency 串行化生产发布（不取消进行中的发布）', (t) => {
  const h = createHarness(t);
  const concurrency = jobConcurrency(h.jobBlock);
  assert.equal(concurrency.group, 'deploy-production');
  assert.equal(concurrency['cancel-in-progress'], false);
});

test('RELEASE_ID = 12 位 SHA + run id + attempt，并驱动唯一的制品名', (t) => {
  const h = createHarness(t);
  const releaseStep = findStep(h.steps, 'Resolve release id');
  const envFile = path.join(h.root, 'github-env');
  fs.writeFileSync(envFile, '');

  const sha = '0123456789abcdef0123456789abcdef01234567';
  const result = runShell(stepScript(releaseStep), {
    env: {
      ...h.env,
      GITHUB_SHA: sha,
      GITHUB_RUN_ID: '1234567890',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_ENV: envFile,
    },
  });
  assert.equal(result.status, 0, `解析 RELEASE_ID 失败: ${result.stderr}`);
  const releaseId = fs
    .readFileSync(envFile, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('RELEASE_ID='))
    ?.slice('RELEASE_ID='.length);
  assert.equal(releaseId, '0123456789ab-1234567890-2');
  assert.match(releaseId, /^[0-9a-f]{12}-\d+-\d+$/);

  // runner 侧打包必须按 RELEASE_ID 命名，并生成可远程校验的 sha256 文件
  const packageStep = findStep(h.steps, 'Package SSR dist');
  const workDir = path.join(h.root, 'workspace');
  fs.mkdirSync(path.join(workDir, 'astro', 'dist', 'client'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'astro', 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'astro', 'dist', 'client', 'app.js'), 'client-bundle');
  fs.writeFileSync(path.join(workDir, 'astro', 'dist', 'server', 'entry.mjs'), 'server-entry');
  const runnerTemp = path.join(h.root, 'runner-temp');
  fs.mkdirSync(runnerTemp, { recursive: true });

  const pack = runShell(stepScript(packageStep), {
    cwd: workDir,
    env: { ...h.env, RUNNER_TEMP: runnerTemp, RELEASE_ID: releaseId },
  });
  assert.equal(pack.status, 0, `打包步骤失败: ${pack.stderr}`);

  const tarPath = path.join(runnerTemp, `dist_pkg-${releaseId}.tar.gz`);
  const shaPath = `${tarPath}.sha256`;
  assert.ok(fs.existsSync(tarPath), `缺少 ${tarPath}`);
  assert.ok(fs.existsSync(shaPath), `缺少 ${shaPath}`);
  const verify = spawnSync('bash', ['-c', 'sha256sum -c "$(basename "$0")"', shaPath], {
    cwd: runnerTemp,
    encoding: 'utf8',
  });
  assert.equal(verify.status, 0, `本地 sha256 校验失败: ${verify.stdout}${verify.stderr}`);

  const entries = execFileSync('tar', ['-tzf', tarPath], { encoding: 'utf8' })
    .trim()
    .split('\n');
  assert.ok(entries.some((entry) => entry.startsWith('client/')), `制品缺少 client/: ${entries}`);
  assert.ok(entries.some((entry) => entry.startsWith('server/')), `制品缺少 server/: ${entries}`);
});

test('上传与远端部署解析到同一个专属发布目录（不含 runner 侧路径）', (t) => {
  const h = createHarness(t);
  const releaseId = '0123456789ab-1234567890-1';
  const runnerTemp = path.join(h.root, 'runner-temp');
  const artifact = packArtifact({ releaseId, outDir: runnerTemp });

  const uploadStep = findStep(h.steps, 'Upload package to isolated remote directory');
  const upload = runShell(stepScript(uploadStep), {
    env: {
      ...h.env,
      RUNNER_TEMP: runnerTemp,
      RELEASE_ID: releaseId,
      SSH_HOST: 'example.test',
      SSH_USER: 'deploy',
      SSH_PORT: '2222',
      SSH_PRIVATE_KEY: 'stub-private-key',
      SSH_KNOWN_HOSTS: KNOWN_HOSTS_SECRET,
    },
  });
  assert.equal(upload.status, 0, `上传步骤失败: ${upload.stderr}\n${upload.stdout}`);

  const remoteDir = path.join(h.remoteRoot, `blog-deploy-${releaseId}`);
  assert.ok(fs.existsSync(remoteDir), `远端缺少发布目录 ${remoteDir}`);
  assert.equal(fs.statSync(remoteDir).mode & 0o777, 0o700, '远端发布目录权限必须是 700');
  const uploadedTar = path.join(remoteDir, artifact.tarName);
  const uploadedSha = path.join(remoteDir, `${artifact.tarName}.sha256`);
  assert.ok(fs.existsSync(uploadedTar), `远端缺少 ${uploadedTar}`);
  assert.ok(fs.existsSync(uploadedSha), `远端缺少 ${uploadedSha}`);
  assert.equal(sha256File(uploadedTar), artifact.hash, '上传后的制品与 runner 侧不一致');

  // 上传命令必须用 ssh 端口 -p、scp 端口 -P：共用一个数组会让 scp 把端口当源文件
  const sshLog = fs.readFileSync(h.env.O1_SSH_LOG, 'utf8');
  const sshLines = sshLog.split('\n').filter((line) => line.startsWith('ssh '));
  const scpLines = sshLog.split('\n').filter((line) => line.startsWith('scp '));
  assert.equal(sshLines.length, 1, `应只做一次远端准备调用: ${sshLines}`);
  assert.equal(scpLines.length, 1, `应只做一次 scp 上传: ${scpLines}`);
  assert.match(sshLines[0], /(?:^|\s)-p 2222(?:\s|$)/, 'ssh 端口旗标应为 -p 22xx');
  assert.match(scpLines[0], /(?:^|\s)-P 2222(?:\s|$)/, 'scp 端口旗标应为 -P 22xx');
  assert.doesNotMatch(scpLines[0], /(?:^|\s)-p 2222(?:\s|$)/, 'scp 不能使用小写 -p 传端口');

  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  // I3：env 传递必须精确，而不是「包含 RELEASE_ID 字样」。
  // 只有 `env.RELEASE_ID === '${{ env.RELEASE_ID }}'` 且 `with.envs === 'RELEASE_ID'`
  // 才能保证远端真的拿到这个变量；写成 ${{ secrets.RELEASE_ID }} 或 envs 漏写都会让
  // 远端 REMOTE_DIR 变成空 RELEASE_ID 的路径（甚至落到共享目录）。
  assert.match(String(deployStep.uses), /^appleboy\/ssh-action@v\d+\.\d+\.\d+$/, '部署步骤 action 形态变化');
  assert.deepEqual(
    deployStep.env,
    { RELEASE_ID: '${{ env.RELEASE_ID }}' },
    '远端步骤 env 必须精确为 RELEASE_ID: ${{ env.RELEASE_ID }}',
  );
  assert.equal(
    String(deployStep.with?.envs ?? '').trim(),
    'RELEASE_ID',
    "ssh-action 的 envs 必须精确声明 'RELEASE_ID'",
  );
  const deployScriptText = stepScript(deployStep);
  assert.ok(
    !deployScriptText.includes('runner.temp'),
    '远端脚本不能引用 runner 侧路径（${{ runner.temp }}），否则跨主机路径漂移',
  );
  // 远端任何一步都不能再使用固定共享路径 /tmp/dist_pkg 解包
  for (const step of h.steps) {
    const script = step.run ?? step.with?.script;
    if (typeof script === 'string') {
      assert.ok(
        !/mkdir -p \/tmp\/dist_pkg|tar xzf [^\n]*\/tmp\/dist_pkg\b/.test(script),
        `步骤「${step.name}」仍在使用共享 /tmp/dist_pkg 路径`,
      );
    }
  }

  const before = snapshotTree(h.prodCurrent);
  fs.writeFileSync(h.env.O1_CURL_LOG, '');
  const deploy = runShell(deployScriptText, { env: { ...h.env, RELEASE_ID: releaseId } });
  assert.equal(deploy.status, 0, `远端部署失败: ${deploy.stderr}\n${deploy.stdout}`);

  // 部署脚本只打印冒烟状态码；公网 200 的硬门禁必须由远端步骤自己完成
  const deployCurlLog = fs.readFileSync(h.env.O1_CURL_LOG, 'utf8');
  assert.match(deployCurlLog, /Web smoke/, '部署后缺少公网冒烟硬门禁（旧流水线会在此变红）');

  // 生产目录被原地更新（旧文件被 --delete 清掉，新文件到位）
  assert.ok(fs.existsSync(path.join(h.prodCurrent, 'astro', 'dist', 'asset.txt')));
  assert.ok(!fs.existsSync(path.join(h.prodCurrent, 'astro', 'dist', 'legacy-astro.txt')));
  assert.ok(fs.existsSync(path.join(h.prodCurrent, 'dist', 'client', 'asset.txt')));
  assert.ok(fs.existsSync(path.join(h.prodCurrent, 'dist', 'server', 'entry.mjs')));
  assert.ok(!fs.existsSync(remoteDir), '发布结束后必须清理本次专属目录');
  assert.notDeepEqual(snapshotTree(h.prodCurrent), before);
});

test('制品或 sha256 被破坏时，在触碰生产目录之前失败', (t) => {
  const h = createHarness(t);
  const runnerTemp = path.join(h.root, 'runner-temp');
  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  const deployScriptText = stepScript(deployStep);
  const before = snapshotTree(h.prodCurrent);

  // 用例 A：制品本身完好，只有校验和不匹配。
  // 这条是「校验闸门」的主证据：去掉 sha256sum -c 时 tar 仍能正常解包并“部署成功”，
  // 所以必须由校验而不是解包失败来拦住。
  const idA = 'aaaaaaaaaaaa-1-1';
  const artifactA = packArtifact({ releaseId: idA, outDir: runnerTemp });
  const dirA = placeArtifact(h.remoteRoot, idA, artifactA);
  fs.writeFileSync(
    path.join(dirA, `${artifactA.tarName}.sha256`),
    `${'0'.repeat(64)}  ${artifactA.tarName}\n`,
  );
  const mismatch = runShell(deployScriptText, { env: { ...h.env, RELEASE_ID: idA } });
  assert.notEqual(mismatch.status, 0, 'sha256 不匹配却返回成功（制品仍被部署）');
  assert.match(`${mismatch.stdout}${mismatch.stderr}`, /sha256|校验/i);
  assert.deepEqual(snapshotTree(h.prodCurrent), before, '校验失败却改动了生产目录');
  assert.ok(!fs.existsSync(dirA), '校验失败后也应清理本次专属目录');

  // 用例 B：校验和记录了原始制品，但制品在传输中被追加了垃圾字节
  const idB = 'bbbbbbbbbbbb-2-2';
  const artifactB = packArtifact({ releaseId: idB, outDir: runnerTemp });
  const dirB = placeArtifact(h.remoteRoot, idB, artifactB);
  fs.appendFileSync(path.join(dirB, artifactB.tarName), 'transport-corruption');
  const corrupted = runShell(deployScriptText, { env: { ...h.env, RELEASE_ID: idB } });
  assert.notEqual(corrupted.status, 0, '制品损坏却返回成功');
  assert.match(`${corrupted.stdout}${corrupted.stderr}`, /sha256|校验/i);
  assert.deepEqual(snapshotTree(h.prodCurrent), before, '制品损坏却改动了生产目录');
  assert.ok(!fs.existsSync(dirB), '失败后也应清理本次专属目录');

  // 用例 C：直接调用 deploy-ssr.sh（不经 CI 远端步骤）也必须自带同一道校验闸门
  const idC = 'cccccccccccc-3-3';
  const artifactC = packArtifact({ releaseId: idC, outDir: runnerTemp });
  const dirC = placeArtifact(h.remoteRoot, idC, artifactC);
  const tamperedSha = path.join(dirC, `${artifactC.tarName}.sha256`);
  fs.writeFileSync(tamperedSha, `${'1'.repeat(64)}  ${artifactC.tarName}\n`);
  const direct = runShell(
    `RELEASE_ID='${idC}' DIST_PKG_TAR='${path.join(dirC, artifactC.tarName)}' ` +
      `DIST_PKG_SHA256='${tamperedSha}' '${h.installedScript}'`,
    { env: h.env },
  );
  assert.notEqual(direct.status, 0, 'deploy-ssr.sh 未拦住校验和不匹配的制品');
  assert.match(`${direct.stdout}${direct.stderr}`, /sha256|校验/i);
  assert.deepEqual(snapshotTree(h.prodCurrent), before, 'deploy-ssr.sh 校验失败却改动了生产目录');
});

test('退出 trap 只清理本次发布目录，不动其他并发发布的临时目录', (t) => {
  const h = createHarness(t);
  const releaseId = 'bbbbbbbbbbbb-2-2';
  const runnerTemp = path.join(h.root, 'runner-temp');
  const artifact = packArtifact({ releaseId, outDir: runnerTemp });
  placeArtifact(h.remoteRoot, releaseId, artifact);

  const otherDir = path.join(h.remoteRoot, 'blog-deploy-OTHER000000-9-1');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'sentinel.txt'), 'other-run');
  fs.writeFileSync(path.join(h.remoteRoot, 'keep-me.txt'), 'keep');

  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  const ok = runShell(stepScript(deployStep), { env: { ...h.env, RELEASE_ID: releaseId } });
  assert.equal(ok.status, 0, `部署失败: ${ok.stderr}`);
  assert.ok(!fs.existsSync(path.join(h.remoteRoot, `blog-deploy-${releaseId}`)), '本次目录未清理');
  assert.ok(fs.existsSync(path.join(otherDir, 'sentinel.txt')), '删除了其他运行的临时目录');
  assert.ok(fs.existsSync(path.join(h.remoteRoot, 'keep-me.txt')), '删除了临时根目录下的其他文件');

  // 失败路径同样只能清理自己
  const badId = 'cccccccccccc-3-3';
  const badArtifact = packArtifact({ releaseId: badId, outDir: runnerTemp });
  const badDir = placeArtifact(h.remoteRoot, badId, badArtifact);
  fs.appendFileSync(path.join(badDir, badArtifact.tarName), 'corrupt');
  const failed = runShell(stepScript(deployStep), { env: { ...h.env, RELEASE_ID: badId } });
  assert.notEqual(failed.status, 0);
  assert.ok(!fs.existsSync(badDir), '失败后未清理本次目录');
  assert.ok(fs.existsSync(path.join(otherDir, 'sentinel.txt')), '失败路径删除了其他运行的临时目录');
});

test('flock 串行化发布：持锁时等待，等待不足时快速失败且不碰生产', async (t) => {
  const h = createHarness(t);
  const releaseId = 'dddddddddddd-4-4';
  const runnerTemp = path.join(h.root, 'runner-temp');
  const artifact = packArtifact({ releaseId, outDir: runnerTemp });
  placeArtifact(h.remoteRoot, releaseId, artifact);

  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  const deployScript = stepScript(deployStep);

  // 条件等待：直到 flock 探测拿不到锁，才认为持有者已经就位（不用固定 sleep(300)）。
  const holder = startLockHolder(h.env.DEPLOY_LOCK_FILE, '2.5');
  await waitForLockHeld(h.env.DEPLOY_LOCK_FILE);

  const startedAt = Date.now();
  const waiting = runShell(deployScript, {
    env: { ...h.env, RELEASE_ID: releaseId, DEPLOY_LOCK_WAIT: '15' },
  });
  const elapsed = Date.now() - startedAt;
  await waitChildExit(holder);
  assert.equal(waiting.status, 0, `持锁等待后部署失败: ${waiting.stderr}`);
  assert.ok(elapsed >= 2000, `未等待 flock 释放（耗时 ${elapsed}ms）`);

  // 反掩盖证据：部署脚本第 4 步的 `sleep 4` 被替身抵消（有调用记录），
  // 且它的调用时刻晚于「锁释放」——所以上面的耗时只能来自锁等待，不是 sleep 4。
  const sleepEntries = fs
    .readFileSync(h.env.O1_SLEEP_LOG, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('sleep 4 '));
  assert.ok(sleepEntries.length > 0, '部署没有执行到 systemctl restart 后的 sleep 4（耗时断言失去意义）');
  const sleepAt = Number(sleepEntries[0].split(' ').pop());
  assert.ok(
    sleepAt - startedAt >= 2000,
    `sleep 4 在锁释放前就被执行（${sleepAt - startedAt}ms）：flock 等待被 sleep 4 掩盖`,
  );

  // 再次持锁，等待上限 0：必须快速失败，且生产目录与并发的其他发布目录不被破坏
  const releaseId2 = 'eeeeeeeeeeee-5-5';
  const artifact2 = packArtifact({ releaseId: releaseId2, outDir: runnerTemp });
  const dir2 = placeArtifact(h.remoteRoot, releaseId2, artifact2);
  const otherDir = path.join(h.remoteRoot, 'blog-deploy-OTHER111111-7-1');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'sentinel.txt'), 'other-run');
  const holder2 = startLockHolder(h.env.DEPLOY_LOCK_FILE, '30');
  await waitForLockHeld(h.env.DEPLOY_LOCK_FILE);

  const before = snapshotTree(h.prodCurrent);
  const sleepLogBeforeBlocked = fs.readFileSync(h.env.O1_SLEEP_LOG, 'utf8');
  const blocked = runShell(deployScript, {
    env: { ...h.env, RELEASE_ID: releaseId2, DEPLOY_LOCK_WAIT: '0' },
  });
  stopLockHolder(holder2);
  await waitChildExit(holder2);
  assert.notEqual(blocked.status, 0, '锁被占用且等待超时时应失败');
  assert.match(`${blocked.stdout}${blocked.stderr}`, /lock|锁/i);
  assert.deepEqual(snapshotTree(h.prodCurrent), before, '拿锁失败却改动了生产目录');
  assert.equal(
    fs.readFileSync(h.env.O1_SLEEP_LOG, 'utf8'),
    sleepLogBeforeBlocked,
    '拿锁失败后仍继续执行了部署步骤（走到了 sleep 4）',
  );
  // 本次已上传的目录允许被自己的 trap 清掉（避免残留），但绝不能删别人的
  assert.ok(!fs.existsSync(dir2), '拿锁失败后本次目录应清理，避免残留在 /tmp');
  assert.ok(fs.existsSync(path.join(otherDir, 'sentinel.txt')), '拿锁失败却删除了其他运行的目录');
});

test('fail-closed：缺 flock / 锁文件打不开 / 缺 sha256 都必须非零退出且不碰生产', (t) => {
  const h = createHarness(t);
  const runnerTemp = path.join(h.root, 'runner-temp');
  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  const deployScriptText = stepScript(deployStep);
  const before = snapshotTree(h.prodCurrent);

  // 用例 A：生产机没有 flock。此前这里只打 WARN 就继续部署，等于串行锁形同虚设。
  const idA = '111111111111-7-1';
  const artifactA = packArtifact({ releaseId: idA, outDir: runnerTemp });
  const dirA = placeArtifact(h.remoteRoot, idA, artifactA);
  const flocklessPath = buildFlocklessPath(path.join(h.root, 'no-flock'), h.binDir);
  const noFlock = runShell(deployScriptText, {
    env: { ...h.env, PATH: flocklessPath, RELEASE_ID: idA },
  });
  assert.notEqual(noFlock.status, 0, 'flock 不存在时仍返回成功（串行锁被静默跳过）');
  assert.match(`${noFlock.stdout}${noFlock.stderr}`, /flock/i);
  assert.doesNotMatch(noFlock.stderr, /WARN: 未安装 flock/, 'flock 缺失必须失败关闭，不得 WARN 后继续');
  assert.deepEqual(snapshotTree(h.prodCurrent), before, 'flock 缺失却改动了生产目录');
  assert.ok(!fs.existsSync(dirA), 'flock 缺失失败后未清理本次专属目录');

  // 用例 B：锁文件打不开（父路径是普通文件，即使以 root 运行也会 ENOTDIR）。
  const idB = '222222222222-8-2';
  const artifactB = packArtifact({ releaseId: idB, outDir: runnerTemp });
  const dirB = placeArtifact(h.remoteRoot, idB, artifactB);
  const notADir = path.join(h.root, 'lock-parent-is-a-file');
  fs.writeFileSync(notADir, 'not a directory');
  const noLock = runShell(`'${h.installedScript}'`, {
    env: {
      ...h.env,
      RELEASE_ID: idB,
      DIST_PKG_TAR: path.join(dirB, artifactB.tarName),
      DIST_PKG_SHA256: path.join(dirB, `${artifactB.tarName}.sha256`),
      DEPLOY_LOCK_FILE: path.join(notADir, 'blog-deploy.lock'),
    },
  });
  assert.notEqual(noLock.status, 0, '锁文件打不开时仍返回成功（无锁继续部署）');
  assert.match(`${noLock.stdout}${noLock.stderr}`, /lock|锁/i);
  assert.doesNotMatch(noLock.stderr, /WARN: 无法打开发布锁/, '锁打不开必须失败关闭，不得 WARN 后继续');
  assert.deepEqual(snapshotTree(h.prodCurrent), before, '锁打不开却改动了生产目录');
  assert.ok(!fs.existsSync(dirB), '锁打不开失败后未清理本次专属目录');

  // 用例 C：既没有 DIST_PKG_SHA256，也不存在制品旁的同名 .sha256 —— 不允许无校验部署。
  const idC = '333333333333-9-3';
  const artifactC = packArtifact({ releaseId: idC, outDir: runnerTemp });
  const dirC = placeArtifact(h.remoteRoot, idC, artifactC);
  fs.rmSync(path.join(dirC, `${artifactC.tarName}.sha256`));
  const noSha = runShell(`'${h.installedScript}'`, {
    env: {
      ...h.env,
      RELEASE_ID: idC,
      DIST_PKG_TAR: path.join(dirC, artifactC.tarName),
    },
  });
  assert.notEqual(noSha.status, 0, '没有任何校验文件时仍返回成功');
  assert.match(`${noSha.stdout}${noSha.stderr}`, /sha256|校验/i);
  assert.doesNotMatch(noSha.stderr, /WARN: 未找到 sha256/, '缺校验文件必须失败关闭，不得 WARN 后继续');
  assert.deepEqual(snapshotTree(h.prodCurrent), before, '缺校验文件却改动了生产目录');
  assert.ok(!fs.existsSync(dirC), '缺校验文件失败后未清理本次专属目录');

  // 正向对照：flock 可用 + 校验文件齐备时同一条远端步骤仍能部署成功。
  // 保证上面三条失败来自「缺失条件」而不是测试环境整体坏掉。
  const idD = '444444444444-a-4';
  const artifactD = packArtifact({ releaseId: idD, outDir: runnerTemp });
  placeArtifact(h.remoteRoot, idD, artifactD);
  const ok = runShell(deployScriptText, { env: { ...h.env, RELEASE_ID: idD } });
  assert.equal(ok.status, 0, `正向对照部署失败: ${ok.stderr}\n${ok.stdout}`);
});

test('fail-closed 在 CI 远端步骤与直接执行 deploy-ssr.sh 两条路径上行为一致', (t) => {
  const h = createHarness(t);
  const runnerTemp = path.join(h.root, 'runner-temp');
  const deployScriptText = stepScript(findStep(h.steps, 'Verify checksum and deploy on server'));
  const flocklessPath = buildFlocklessPath(path.join(h.root, 'no-flock'), h.binDir);
  const notADir = path.join(h.root, 'lock-parent-is-a-file');
  fs.writeFileSync(notADir, 'not a directory');

  // 「CI 与脚本路径一致」：每一条失败关闭条件都必须同时覆盖
  //   ① CI 远端步骤实际执行的脚本片段；② 生产机上直接执行的 deploy-ssr.sh。
  // 两者都要非零退出、给出可诊断错误、生产目录逐字节不变、并清理本次专属目录。
  const gates = [
    { name: '缺 flock', env: { PATH: flocklessPath }, expect: /flock/i },
    {
      name: '锁文件无法打开',
      env: { DEPLOY_LOCK_FILE: path.join(notADir, 'blog-deploy.lock') },
      expect: /lock|锁/i,
    },
    { name: '缺 sha256 校验文件', env: {}, dropSha: true, expect: /sha256|校验/i },
  ];

  const makeRelease = (releaseId) => {
    const artifact = packArtifact({ releaseId, outDir: runnerTemp });
    return { artifact, dir: placeArtifact(h.remoteRoot, releaseId, artifact) };
  };

  for (const [index, gate] of gates.entries()) {
    const before = snapshotTree(h.prodCurrent);

    // 路径一：CI 远端步骤（生产机登录 shell 实际执行的那段脚本）
    const ciId = `c1c1c1c1c1c1-${index}-1`;
    const ciRelease = makeRelease(ciId);
    if (gate.dropSha) fs.rmSync(path.join(ciRelease.dir, `${ciRelease.artifact.tarName}.sha256`));
    const ci = runShell(deployScriptText, {
      env: { ...h.env, ...gate.env, RELEASE_ID: ciId },
    });
    assert.notEqual(ci.status, 0, `[CI] ${gate.name} 时仍返回成功`);
    assert.match(`${ci.stdout}${ci.stderr}`, gate.expect, `[CI] ${gate.name} 缺少可诊断错误`);
    assert.deepEqual(snapshotTree(h.prodCurrent), before, `[CI] ${gate.name} 却改动了生产目录`);
    assert.ok(!fs.existsSync(ciRelease.dir), `[CI] ${gate.name} 失败后未清理本次专属目录`);

    // 路径二：生产机上直接执行 deploy-ssr.sh（手工/运维路径必须同一闸门）
    const directId = `d2d2d2d2d2d2-${index}-1`;
    const directRelease = makeRelease(directId);
    if (gate.dropSha) {
      fs.rmSync(path.join(directRelease.dir, `${directRelease.artifact.tarName}.sha256`));
    }
    const directParts = [
      `RELEASE_ID='${directId}'`,
      `DIST_PKG_TAR='${path.join(directRelease.dir, directRelease.artifact.tarName)}'`,
    ];
    if (!gate.dropSha) {
      directParts.push(
        `DIST_PKG_SHA256='${path.join(directRelease.dir, `${directRelease.artifact.tarName}.sha256`)}'`,
      );
    }
    const direct = runShell(`${directParts.join(' ')} '${h.installedScript}'`, {
      env: { ...h.env, ...gate.env },
    });
    assert.notEqual(direct.status, 0, `[direct] ${gate.name} 时仍返回成功`);
    assert.match(`${direct.stdout}${direct.stderr}`, gate.expect, `[direct] ${gate.name} 缺少可诊断错误`);
    assert.deepEqual(snapshotTree(h.prodCurrent), before, `[direct] ${gate.name} 却改动了生产目录`);
    assert.ok(!fs.existsSync(directRelease.dir), `[direct] ${gate.name} 失败后未清理本次专属目录`);
  }
});

test('发布过程中专属目录为 700，冒烟地址兼容 .env.ssr 的 HOST=，且远端步骤可在 POSIX shell 下执行', (t) => {
  const h = createHarness(t);
  const releaseId = 'ffffffffffff-6-6';
  const runnerTemp = path.join(h.root, 'runner-temp');
  const artifact = packArtifact({ releaseId, outDir: runnerTemp });
  placeArtifact(h.remoteRoot, releaseId, artifact);

  const rsyncLog = h.env.O1_RSYNC_LOG;
  fs.writeFileSync(rsyncLog, '');
  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  // 用 POSIX shell（dash）执行：生产机登录 shell 不保证是 bash
  const result = runPosixShell(stepScript(deployStep), {
    env: {
      ...h.env,
      RELEASE_ID: releaseId,
      O1_RSYNC_PROBE: path.join(h.remoteRoot, `blog-deploy-${releaseId}`),
    },
  });
  assert.equal(result.status, 0, `部署失败: ${result.stderr}`);

  const probeModes = fs
    .readFileSync(rsyncLog, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('probe-mode='))
    .map((line) => line.slice('probe-mode='.length));
  assert.ok(probeModes.length > 0, 'rsync 探针没有被调用');
  assert.deepEqual(new Set(probeModes), new Set(['700']), `发布中临时目录权限不是 700: ${probeModes}`);

  const curlLog = fs.readFileSync(h.env.O1_CURL_LOG, 'utf8');
  assert.match(curlLog, /http:\/\/10\.99\.0\.7:4321\//, '未按 .env.ssr 的 HOST= 做 SSR 冒烟');
});

// ─────────────────────────────────────────────────────────────────────────────
// C1 / I1 / I2 / I4：生产机脚本门禁与上传通道加固
// ─────────────────────────────────────────────────────────────────────────────

test('C1: 生产机脚本带版本契约，远端校验版本并显式用 bash 执行（旧脚本不得静默降级）', (t) => {
  const h = createHarness(t);
  const scriptText = fs.readFileSync(DEPLOY_SCRIPT_PATH, 'utf8');
  const versionMatch = scriptText.match(/^DEPLOY_SCRIPT_VERSION="([^"]+)"$/m);
  assert.ok(versionMatch, 'deploy-ssr.sh 缺少列首 DEPLOY_SCRIPT_VERSION 常量');
  const version = versionMatch[1];
  assert.match(version, /^\d{4}-\d{2}-\d{2}\.\d+$/, `版本号形态异常：${version}`);

  // 内容哈希门禁：探测绝不能执行旧脚本，旧脚本可能忽略参数并直接部署。
  const hashMatch = scriptText.match(/^DEPLOY_SCRIPT_SHA256="([a-f0-9]{64})"$/m);
  assert.ok(hashMatch, 'deploy-ssr.sh 缺少列首 DEPLOY_SCRIPT_SHA256');
  assert.equal(hashMatch[1], deployScriptContentHash(scriptText), '登记哈希必须等于规范化脚本内容');

  const deployScriptText = stepScript(findStep(h.steps, 'Verify checksum and deploy on server'));
  const expectedMatch = deployScriptText.match(/^EXPECTED_DEPLOY_SCRIPT_SHA256="([a-f0-9]{64})"$/m);
  assert.ok(expectedMatch, 'CI 远端步骤缺少 EXPECTED_DEPLOY_SCRIPT_SHA256 常量');
  assert.equal(expectedMatch[1], hashMatch[1], 'CI 哈希与脚本登记哈希不一致');
  const deployCommands = deployScriptText.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  assert.doesNotMatch(deployCommands, /--print-version/, '禁止用执行旧脚本的方式探测版本');
  assert.match(deployScriptText, /sed\s+'\/\^DEPLOY_SCRIPT_SHA256=/, '远端必须只读计算规范化脚本内容哈希');
  assert.match(
    deployScriptText,
    /bash\s+"\$DEPLOY_SCRIPT"/,
    '远端步骤必须显式用 bash 执行生产机脚本（不依赖可执行位/shebang）',
  );
  assert.match(deployScriptText, /install -m0755/, '失败信息缺少一次性安装指引 install -m0755');
});

test('I1/I2: 上传通道强制主机指纹校验与 SSH 超时，缺 known_hosts 在任何网络调用前失败', (t) => {
  const h = createHarness(t);
  const releaseId = '555555555555-5-5';
  const runnerTemp = path.join(h.root, 'runner-temp');
  packArtifact({ releaseId, outDir: runnerTemp });

  const uploadStep = findStep(h.steps, 'Upload package to isolated remote directory');
  const uploadScript = stepScript(uploadStep);
  for (const opt of ['ConnectTimeout=15', 'ServerAliveInterval=15', 'ServerAliveCountMax=4']) {
    assert.ok(uploadScript.includes(opt), `上传步骤缺少 ssh 选项 ${opt}`);
  }
  assert.equal(
    uploadStep.env?.SSH_KNOWN_HOSTS,
    '${{ secrets.SSH_KNOWN_HOSTS }}',
    '上传步骤必须从 secrets.SSH_KNOWN_HOSTS 取主机指纹',
  );
  const deployStep = findStep(h.steps, 'Verify checksum and deploy on server');
  assert.equal(
    deployStep.with?.fingerprint,
    '${{ secrets.SSH_FINGERPRINT }}',
    '真正执行部署的 ssh-action 也必须固定主机指纹',
  );
  const identityGate = findStep(h.steps, 'Verify SSH host identity is configured');
  assert.equal(identityGate.env?.SSH_FINGERPRINT, '${{ secrets.SSH_FINGERPRINT }}');
  assert.match(stepScript(identityGate), /-z\s+"\$\{SSH_FINGERPRINT\}"/);
  assert.ok(
    h.steps.indexOf(identityGate) < h.steps.indexOf(deployStep),
    '指纹缺失门禁必须在远端执行之前',
  );

  // 超时门禁：job 与两个网络步骤都必须有 timeout-minutes，避免 runner 挂到 6 小时。
  const jobTimeoutLine = h.jobBlock.find((line) => /^ {4}timeout-minutes:\s*\d+\s*$/.test(line));
  assert.ok(jobTimeoutLine, 'deploy job 缺少 timeout-minutes');
  const jobTimeout = Number(jobTimeoutLine.split(':')[1].trim());
  assert.ok(jobTimeout >= 35 && jobTimeout <= 60, `deploy job timeout-minutes 不合理：${jobTimeout}`);
  for (const name of ['Upload package to isolated remote directory', 'Verify checksum and deploy on server']) {
    const step = findStep(h.steps, name);
    const value = Number(step['timeout-minutes']);
    assert.ok(
      Number.isInteger(value) && value >= 1 && value <= 20,
      `步骤「${name}」缺少合理的 timeout-minutes（实际 ${step['timeout-minutes']}）`,
    );
  }

  const baseEnv = {
    ...h.env,
    RUNNER_TEMP: runnerTemp,
    RELEASE_ID: releaseId,
    SSH_HOST: 'example.test',
    SSH_USER: 'deploy',
    SSH_PORT: '2222',
    SSH_PRIVATE_KEY: 'stub-private-key',
  };

  // 缺 secret：必须在写入私钥/建立网络连接之前失败，且远端不产生任何目录。
  fs.writeFileSync(h.env.O1_SSH_LOG, '');
  const missing = runShell(uploadScript, { env: { ...baseEnv, SSH_KNOWN_HOSTS: '' } });
  assert.notEqual(missing.status, 0, '缺少 SSH_KNOWN_HOSTS 却返回成功');
  assert.match(`${missing.stdout}${missing.stderr}`, /SSH_KNOWN_HOSTS/, '缺少主机指纹时没有可诊断错误');
  assert.equal(
    fs.readFileSync(h.env.O1_SSH_LOG, 'utf8').trim(),
    '',
    '缺少 SSH_KNOWN_HOSTS 时仍然发起了 ssh/scp',
  );
  assert.ok(
    !fs.existsSync(path.join(h.remoteRoot, `blog-deploy-${releaseId}`)),
    '缺少 SSH_KNOWN_HOSTS 时仍然创建了远端目录',
  );

  // 有 secret：known_hosts 落盘内容必须与 secret 一致，ssh/scp 都必须强制校验且带超时/保活。
  fs.writeFileSync(h.env.O1_SSH_LOG, '');
  const ok = runShell(uploadScript, { env: { ...baseEnv, SSH_KNOWN_HOSTS: KNOWN_HOSTS_SECRET } });
  assert.equal(ok.status, 0, `上传步骤失败: ${ok.stderr}\n${ok.stdout}`);

  const knownHostsFile = path.join(runnerTemp, 'deploy-known-hosts');
  assert.equal(
    fs.readFileSync(h.env.O1_KNOWN_HOSTS_SNAPSHOT, 'utf8').trim(),
    KNOWN_HOSTS_SECRET,
    'SSH 实际读取的 known_hosts 内容必须与 secret 一致',
  );
  assert.equal(fs.existsSync(knownHostsFile), false, '上传完成后必须清理主机密钥临时文件');

  const sshLog = fs.readFileSync(h.env.O1_SSH_LOG, 'utf8').trim().split('\n');
  assert.equal(sshLog.length, 2, `应只有一次 ssh + 一次 scp：${sshLog}`);
  for (const line of sshLog) {
    assert.match(line, /StrictHostKeyChecking=yes/, `未强制主机指纹校验：${line}`);
    assert.doesNotMatch(line, /accept-new|StrictHostKeyChecking=no/, `仍在使用 TOFU 指纹信任：${line}`);
    assert.ok(line.includes(`UserKnownHostsFile=${knownHostsFile}`), `未使用部署专用 known_hosts：${line}`);
    for (const opt of ['ConnectTimeout=15', 'ServerAliveInterval=15', 'ServerAliveCountMax=4']) {
      assert.ok(line.includes(opt), `连接缺少 ${opt}：${line}`);
    }
  }
});

test('I4: 远端发布必须调用生产机脚本，缺脚本/版本不符时失败关闭，绝不内联 rsync 兜底', (t) => {
  const h = createHarness(t);
  const runnerTemp = path.join(h.root, 'runner-temp');
  const deployScriptText = stepScript(findStep(h.steps, 'Verify checksum and deploy on server'));

  // 结构性门禁：远端步骤只负责校验 + 调用脚本，不能自己写生产目录。
  // 若有人把部署逻辑内联回 rsync，这条断言立刻变红（不允许“脚本没了也全绿”）。
  // 只看可执行行（忽略注释），并按命令 token 匹配，避免误伤说明文字。
  const executable = deployScriptText
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  assert.doesNotMatch(
    executable,
    /(?:^|\n)[ \t]*rsync\s|[;&|]\s*rsync\s/,
    '远端步骤出现内联 rsync：必须调用生产机已安装的 deploy-ssr.sh，不得回退内联部署',
  );
  assert.match(deployScriptText, /bash\s+"\$DEPLOY_SCRIPT"/, '远端步骤没有调用 $DEPLOY_SCRIPT');
  assert.match(deployScriptText, /DIST_PKG_TAR="\$PKG"/, '调用脚本时没有传 DIST_PKG_TAR');
  assert.match(deployScriptText, /DIST_PKG_SHA256="\$SHA"/, '调用脚本时没有传 DIST_PKG_SHA256');
  assert.match(deployScriptText, /RELEASE_ID="\$RELEASE_ID"/, '调用脚本时没有传 RELEASE_ID');

  // 生产目录快照排除 scripts/：安装/替换生产机脚本是测试夹具的准备动作，
  // 不是被断言的「部署写入」。其余 astro/dist、dist/*、.env 都不允许被动。
  const snapshotDeployed = () => {
    const snapshot = snapshotTree(h.prodCurrent);
    for (const key of Object.keys(snapshot)) {
      if (key.startsWith('scripts/')) delete snapshot[key];
    }
    return snapshot;
  };
  const before = snapshotDeployed();
  const place = (releaseId) => {
    const artifact = packArtifact({ releaseId, outDir: runnerTemp });
    return { artifact, dir: placeArtifact(h.remoteRoot, releaseId, artifact) };
  };
  const runRemote = (releaseId) =>
    runShell(deployScriptText, { env: { ...h.env, RELEASE_ID: releaseId } });

  // 1) 生产机没有安装脚本 → 失败关闭，生产目录零改动，并给出一次性安装指引。
  const missingId = '666666666666-6-1';
  place(missingId);
  fs.rmSync(h.installedScript);
  fs.writeFileSync(h.env.O1_RSYNC_LOG, '');
  const missing = runRemote(missingId);
  assert.notEqual(missing.status, 0, '生产机缺少部署脚本却返回成功');
  assert.match(`${missing.stdout}${missing.stderr}`, /deploy-ssr\.sh/, '缺少脚本时错误信息不可诊断');
  assert.match(`${missing.stdout}${missing.stderr}`, /install -m0755/, '缺少一次性安装指引 install -m0755');
  assert.deepEqual(snapshotDeployed(), before, '脚本缺失却改动了生产目录');
  assert.equal(
    fs.readFileSync(h.env.O1_RSYNC_LOG, 'utf8').trim(),
    '',
    '脚本缺失时仍然执行了 rsync（说明走了内联兜底）',
  );

  // 2) 已安装脚本版本不符（旧脚本）→ 失败关闭，且旧脚本体一行都不许执行。
  const staleId = '777777777777-7-1';
  const stale = place(staleId);
  const legacySentinel = path.join(h.root, 'legacy-script-executed');
  writeExecutable(
    h.installedScript,
    `#!/usr/bin/env bash
# 真实旧脚本会忽略参数直接部署；该 sentinel 证明握手是否执行了它。
printf 'executed\\n' > '${legacySentinel}'
exit 0
`,
  );
  const staleRun = runRemote(staleId);
  assert.notEqual(staleRun.status, 0, '旧版本部署脚本仍被执行');
  assert.match(`${staleRun.stdout}${staleRun.stderr}`, /哈希|hash/i, '哈希不符时错误信息不可诊断');
  assert.ok(!fs.existsSync(legacySentinel), '哈希门禁不得执行忽略参数的旧脚本体');
  assert.deepEqual(snapshotDeployed(), before, '版本不符却改动了生产目录');
  assert.ok(!fs.existsSync(stale.dir), '版本不符失败后未清理本次专属目录');

  // 3) 更老的脚本连 --print-version 都没有 → 版本读空，同样失败关闭。
  const ancientId = '888888888888-8-1';
  place(ancientId);
  writeExecutable(h.installedScript, '#!/usr/bin/env bash\nexit 0\n');
  const ancient = runRemote(ancientId);
  assert.notEqual(ancient.status, 0, '不支持 --print-version 的脚本仍被接受');

  // 4) 正向对照：装回真实脚本 → 发布成功，证明失败来自门禁而不是环境坏掉。
  const okId = '999999999999-9-1';
  place(okId);
  fs.copyFileSync(DEPLOY_SCRIPT_PATH, h.installedScript);
  fs.chmodSync(h.installedScript, 0o755);
  const ok = runRemote(okId);
  assert.equal(ok.status, 0, `正向对照部署失败: ${ok.stderr}\n${ok.stdout}`);
  assert.ok(fs.existsSync(path.join(h.prodCurrent, 'astro', 'dist', 'asset.txt')));
});
