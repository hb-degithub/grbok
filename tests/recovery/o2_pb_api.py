#!/usr/bin/env python3
"""O2 隔离恢复演练 - PocketBase 0.22.48 生命周期与 API 校验助手。

设计约束：
  * 只用环境变量指向的官方 PB 0.22.48 二进制，不下载、不安装、不连接线上主机。
  * 仅绑定 127.0.0.1 的随机端口，不暴露公开端口。
  * 所有数据目录由调用方（o2-backup-restore-drill.sh）用 mktemp 创建。
  * PB 0.22.48 实测行为：`pb_migrations` 目录按 <数据目录>/../pb_migrations 解析
    （因此生产镜像把仓库挂到 /pb_migrations，而 --dir=/pb_data）；
    全新库上同时存在用户迁移时，用户迁移会先于核心系统迁移执行而失败，
    故 bootstrap 先不带迁移启动一次完成核心建表，再挂迁移执行仓库迁移。

子命令：
  bootstrap --data-dir D --migrations SRC
  seed      --data-dir D --email E --password P --attach PATH
  read      --data-dir D --expect-title T [--expect-sha S]
"""
import argparse
import base64
import hashlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

LOG_PREFIX = "[o2-pb]"


def log(*args):
    print(LOG_PREFIX, *args, file=sys.stderr, flush=True)


def die(msg, code=1):
    print(f"{LOG_PREFIX} FATAL: {msg}", file=sys.stderr, flush=True)
    sys.exit(code)


def env_bin(name, label):
    path = os.environ.get(name, "")
    if not path or not os.access(path, os.X_OK):
        die(f"{label} 不可执行：{name}={path!r}（由演练脚本注入临时目录工具）")
    return path


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class PB:
    """单个隔离 PocketBase 进程（127.0.0.1:随机端口）。"""

    def __init__(self, data_dir):
        self.data_dir = os.path.abspath(data_dir)
        self.bin = env_bin("O2_PB_BIN", "PocketBase 0.22.48 二进制")
        self.proc = None
        self.port = None
        self.log_path = os.path.join(os.path.dirname(self.data_dir), "pb-instance.log")
        self.log_fh = None

    def start(self, timeout=90):
        if self.proc is not None:
            raise RuntimeError("instance already started")
        self.port = free_port()
        self.log_fh = open(self.log_path, "w", encoding="utf-8")
        # cwd 取数据目录的父目录，等价生产 /pb_data 的 base
        self.proc = subprocess.Popen(
            [self.bin, "serve", f"--http=127.0.0.1:{self.port}",
             f"--dir={self.data_dir}", "--dev=false"],
            cwd=os.path.dirname(self.data_dir),
            stdout=self.log_fh, stderr=subprocess.STDOUT,
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                self._dump_log()
                raise RuntimeError(f"PocketBase 提前退出，code={self.proc.returncode}")
            try:
                body = urllib.request.urlopen(
                    f"http://127.0.0.1:{self.port}/api/health", timeout=1).read()
                if json.loads(body).get("code") == 200:
                    log(f"PB ready on 127.0.0.1:{self.port} (dir={self.data_dir})")
                    return self
            except Exception:
                pass
            time.sleep(0.25)
        self._dump_log()
        raise RuntimeError("PocketBase 启动超时")

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=10)
        self.proc = None
        if self.log_fh:
            self.log_fh.flush()
            self.log_fh.close()
            self.log_fh = None

    def _dump_log(self):
        try:
            with open(self.log_path, encoding="utf-8", errors="replace") as fh:
                tail = fh.read().splitlines()[-40:]
            print("\n".join(tail), file=sys.stderr)
        except OSError:
            pass

    # ---- HTTP ----
    def _url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    def request(self, method, path, body=None, headers=None, tok=None):
        hdrs = dict(headers or {})
        if tok:
            hdrs["Authorization"] = tok
        req = urllib.request.Request(self._url(path), data=body, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:600]
            raise RuntimeError(f"{method} {path} -> HTTP {exc.code}: {detail}")

    def get(self, path, tok=None):
        hdrs = {"Authorization": tok} if tok else {}
        req = urllib.request.Request(self._url(path), headers=hdrs)
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read()

    def admin_token(self, email, password):
        out = self.request("POST", "/api/admins/auth-with-password",
                           json.dumps({"identity": email, "password": password}).encode(),
                           {"Content-Type": "application/json"})
        return out["token"]

    def post_json(self, path, payload, tok):
        return self.request("POST", path, json.dumps(payload).encode(),
                            {"Content-Type": "application/json"}, tok)


def admin_create(data_dir, email, password):
    pb_bin = env_bin("O2_PB_BIN", "PocketBase 0.22.48 二进制")
    res = subprocess.run(
        [pb_bin, "admin", "create", email, password, f"--dir={os.path.abspath(data_dir)}"],
        capture_output=True, text=True)
    if res.returncode != 0:
        die(f"pocketbase admin create 失败：{(res.stdout + res.stderr).strip()[:400]}")


def count_collections(data_dir):
    sqlite_bin = env_bin("O2_SQLITE3_BIN", "sqlite3")
    out = subprocess.run(
        [sqlite_bin, os.path.join(data_dir, "data.db"),
         "SELECT count(*) FROM _collections;"],
        capture_output=True, text=True)
    if out.returncode != 0:
        die(f"读取 _collections 失败：{out.stderr.strip()[:300]}")
    return int(out.stdout.strip() or 0)


def valid_png_with_suffix(suffix: bytes) -> bytes:
    """1x1 合法 PNG（PB 按内容嗅探 image/png），尾部附加唯一字节用于 SHA 区分。"""
    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/"
        "q5BdxAAAAABJRU5ErkJggg==")
    return png + suffix


def cmd_bootstrap(args):
    data_dir = os.path.abspath(args.data_dir)
    os.makedirs(data_dir, exist_ok=True)
    migrations_src = os.path.abspath(args.migrations)
    if not os.path.isdir(migrations_src):
        die(f"迁移目录不存在：{migrations_src}")
    sibling = os.path.join(os.path.dirname(data_dir), "pb_migrations")
    if os.path.exists(sibling):
        shutil.rmtree(sibling)

    # 第一阶段：无迁移，仅核心系统表
    inst = PB(data_dir)
    inst.start()
    inst.stop()
    core = count_collections(data_dir)
    if core < 1:
        die("核心引导失败：_collections 为空")
    log(f"核心建表完成：_collections={core}")

    # 第二阶段：挂仓库迁移（sibling 位置，等价生产 /pb_migrations）
    shutil.copytree(migrations_src, sibling)
    inst = PB(data_dir)
    inst.start()
    inst.stop()
    total = count_collections(data_dir)
    if total <= core:
        die(f"仓库迁移未生效：_collections 仍为 {total}（核心 {core}）")
    log(f"仓库迁移应用完成：_collections={total}")
    print(json.dumps({"core_collections": core, "collections": total}))


def _upload_multipart(inst, path, fields, file_field, filename, content, mime, tok):
    boundary = "----o2" + uuid.uuid4().hex
    chunks = []
    for name, value in fields.items():
        chunks.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode())
    chunks.append(
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; "
         f"filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n").encode())
    chunks.append(content + b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    body = b"".join(chunks)
    return inst.request("POST", path, body,
                        {"Content-Type": f"multipart/form-data; boundary={boundary}"}, tok)


def cmd_seed(args):
    data_dir = os.path.abspath(args.data_dir)
    email = args.email
    password = args.password
    attach_path = os.path.abspath(args.attach)

    admin_create(data_dir, email, password)

    attachment = valid_png_with_suffix(b"O2-DRILL-" + uuid.uuid4().hex.encode())
    with open(attach_path, "wb") as fh:
        fh.write(attachment)
    attach_sha = hashlib.sha256(attachment).hexdigest()

    inst = PB(data_dir)
    inst.start()
    try:
        tok = inst.admin_token(email, password)
        # 作者用户（users 为 auth 集合）
        user_email = f"author-{uuid.uuid4().hex[:8]}@o2.invalid"
        user = inst.post_json("/api/collections/users/records", {
            "email": user_email, "emailVisibility": False,
            "password": "O2AuthorPass!2345", "passwordConfirm": "O2AuthorPass!2345",
            "name": "O2 演练作者", "role": "author", "verified": True,
        }, tok)
        # 文章记录（真实 posts 集合 schema / 真实 listRule: status="published" 公开可读）
        post = inst.post_json("/api/collections/posts/records", {
            "title": args.post_title,
            "slug": "o2-drill-post",
            "content": "<p>O2 加密备份隔离恢复演练正文</p>",
            "excerpt": "O2 drill",
            "status": "published",
            "author": user["id"],
            "published_at": time.strftime("%Y-%m-%d %H:%M:%S.000Z", time.gmtime()),
        }, tok)
        # 附件记录（media_assets.file 为必填 file 字段）
        media = _upload_multipart(
            inst, "/api/collections/media_assets/records",
            {"uploader": user["id"], "alt": "O2 drill attachment"},
            "file", "o2-drill.png", attachment, "image/png", tok)
        print(json.dumps({
            "user_id": user["id"], "post_id": post["id"], "post_title": post["title"],
            "media_id": media["id"], "file_name": media["file"],
            "attach_path": attach_path, "attach_sha256": attach_sha,
            "attach_bytes": len(attachment),
        }, ensure_ascii=False))
    finally:
        inst.stop()


def cmd_read(args):
    data_dir = os.path.abspath(args.data_dir)
    expect_title = args.expect_title
    if os.environ.get("O2_RESTORE_MIGRATIONS"):
        src = os.path.abspath(os.environ["O2_RESTORE_MIGRATIONS"])
        sibling = os.path.join(os.path.dirname(data_dir), "pb_migrations")
        if os.path.isdir(sibling):
            shutil.rmtree(sibling)
        shutil.copytree(src, sibling)
        log(f"挂载仓库迁移（等价生产 /pb_migrations）：{sibling}")

    inst = PB(data_dir)
    inst.start()
    try:
        # 文章：匿名公开读（验证 posts 的真实 listRule: status="published" 可用）
        posts = json.loads(inst.get("/api/collections/posts/records?perPage=200"))
        titles = [it["title"] for it in posts["items"]]
        found = expect_title in titles
        log(f"匿名读取 posts.totalItems={posts['totalItems']}，命中演练文章={found}")

        # 附件：media_assets 的 listRule 不对匿名开放，按运维视角用 super admin token 读
        tok = None
        if args.email and args.password:
            tok = inst.admin_token(args.email, args.password)
        media = json.loads(inst.get("/api/collections/media_assets/records?perPage=200", tok))
        if not media["items"]:
            die("恢复实例中 media_assets 为空，无法校验附件")
        item = media["items"][0]
        blob = inst.get(f"/api/files/media_assets/{item['id']}/{item['file']}", tok)
        got_sha = hashlib.sha256(blob).hexdigest()
        ok = found and (not args.expect_sha or got_sha == args.expect_sha)
        result = {
            "posts_total": posts["totalItems"], "post_titles": titles,
            "expected_title_present": found,
            "attachment_via_api_sha256": got_sha,
            "attachment_sha_matches_source": (not args.expect_sha) or got_sha == args.expect_sha,
            "attachment_bytes": len(blob),
            "attachment_auth": "superadmin" if tok else "anonymous",
        }
        print(json.dumps(result, ensure_ascii=False))
        if not ok:
            die(f"恢复后 API 校验失败：title_present={found} sha_match={result['attachment_sha_matches_source']}")
    finally:
        inst.stop()


def main():
    parser = argparse.ArgumentParser(description="O2 恢复演练 PocketBase 助手")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("bootstrap")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--migrations", required=True)
    p.set_defaults(func=cmd_bootstrap)

    p = sub.add_parser("seed")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--email", required=True)
    p.add_argument("--password", required=True)
    p.add_argument("--attach", required=True)
    p.add_argument("--post-title", default="O2 演练文章：加密备份恢复")
    p.set_defaults(func=cmd_seed)

    p = sub.add_parser("read")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--expect-title", required=True)
    p.add_argument("--expect-sha", default="")
    p.add_argument("--email", default="")
    p.add_argument("--password", default="")
    p.set_defaults(func=cmd_read)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
