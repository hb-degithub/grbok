#!/usr/bin/env python3
r"""R3 真实 PocketBase 搜索相关性基线（0.22.48）。

目的
----
在**未改动生产代码**的前提下，用真实 PocketBase 0.22.48 + 仓库自己的
`pb_hooks/search_api.pb.js` 与 `pb_migrations/` 复现 R3 报告的行为：

  `findRecordsByFilter(..., limit, 0)` 先截取 limit 条候选，再在候选内打分排序。
  因此当「正文命中」的新文章 ≥ limit 时，标题精确命中的旧文章根本进不了候选集。

本脚本只做两件事：
  1. 搭一个隔离实例：127.0.0.1 随机端口、临时数据目录、绝对不碰生产；
  2. 用固定夹具跑查询，逐条判定「当前行为」是否符合 R3 目标契约：
     - RED   = 相关性/稳定性断言（R3 修复前 4 条失败，作为实现的 RED 门禁）
     - GUARD = `%` / `_` / `\` / 双引号 / 中文两字 / 草稿过滤 / 摘要分级 /
               标签槽位 / total 语义等守卫（R3 修复前 12 条通过）
  3. R3 修复后本脚本是 GREEN 门禁（退出码 0），同时锁定实现阶段的契约细节：
     - 分级顺序：标题精确 > 标题包含 > 摘要包含 > 正文包含；
     - 标签固定排在全部匹配文章之后，且只占剩余 limit 名额（limit=10 时无标签）；
     - total 是完整匹配数，不随 limit 截断（limit=10 时 total=16、results=10）；
     - 同一请求重复执行顺序稳定，同 published_at 同分按 id DESC。

复用
----
PB 生命周期、admin token、SQLite 计数等直接复用 `tests/recovery/o2_pb_api.py`
（O2 的真实 PB 实例 helper），只补两处本任务需要的东西：
  * 两阶段 bootstrap（先核心建表，再挂仓库迁移），原因见 o2_pb_api.py 文档字符串；
  * pb_hooks 只放 `search_api.pb.js`（搜索行为完全由它决定，避免其它 hook 的
    限流/邮件副作用污染基线）。

退出码
------
0 = 全部 GUARD 通过且没有 RED（说明实现已达标）
1 = 存在 RED（当前实现的预期结果）或 GUARD 失败
"""

import importlib.util
import json
import os
import shutil
import statistics
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
O2_HELPER = REPO_ROOT / "tests" / "recovery" / "o2_pb_api.py"

DEFAULT_PB = "/tmp/o2-verify-tools/pb/pocketbase"
DEFAULT_SQLITE = "/tmp/o2-verify-tools/sqlite3"

# 本基线锁定的真实 PocketBase 版本。pre-deploy 门禁要求精确匹配：
# 版本不符时以退出码 2 失败，而不是“跳过”或标绿。
REQUIRED_PB_VERSION = "0.22.48"

# ---------------------------------------------------------------------------
# 夹具（固定语料）
#
# 主词 "缓存"（中文两字，同时覆盖「中文两字子串」语义）：
#   OLD_EXACT        2024-01-01  标题 == "缓存"（标题精确命中，最旧）
#   TITLE_CONTAINS   2026-09-01  标题包含"缓存"（标题包含，比 12 篇正文命中更旧）
#   BODY_01..BODY_12 2026-11-01..12  仅正文命中（12 篇，均比上面两篇新）
#   EXCERPT_ONLY     2026-11-15  仅摘要命中（最新，用于验证「摘要包含 > 正文包含」）
#   结果：R3 修复前默认 limit=10 时按 -published_at 取到的 10 条全是正文命中，
#         OLD_EXACT / TITLE_CONTAINS 都被提前截掉；修复后必须先分级再截取。
#
# 其它分组：
#   TIE_A / TIE_B    同一 published_at、同分（仅正文命中"并发"），用于稳定排序
#   DRAFT            标题命中但 status=draft，任何查询都不得出现
#   TAG "缓存"        匹配标签，score=3
#   PCT / UNDER_A / UNDER_B / BS   `%` `_` `\` 字面量守卫
# ---------------------------------------------------------------------------

TERM = "缓存"
TIE_TERM = "并发"

OLD_SLUG = "r3-old-cache-guide"
OLD_DATE = "2024-01-01 00:00:00.000Z"

TITLE_CONTAINS_SLUG = "r3-title-contains-cache"
TITLE_CONTAINS_DATE = "2026-09-01 00:00:00.000Z"

EXCERPT_SLUG = "r3-excerpt-only-cache"
EXCERPT_DATE = "2026-11-15 00:00:00.000Z"

BODY_COUNT = 12
BODY_BASE_DATE = "2026-11-01"

TIE_DATE = "2026-10-01 00:00:00.000Z"
DRAFT_SLUG = "r3-draft-cache"

TAG_NAME = "缓存"
TAG_SLUG = "cache"

# 与正文无关的守卫语料
PCT_SLUG = "r3-literal-percent"
UNDER_A_SLUG = "r3-literal-underscore"
UNDER_B_SLUG = "r3-underscore-lookalike"
BS_SLUG = "r3-literal-backslash"


def body_date(index: int) -> str:
    """2026-11-01 .. 2026-11-12，index 从 1 开始。"""
    return f"{BODY_BASE_DATE[:-2]}{index:02d} 00:00:00.000Z"


def load_o2():
    spec = importlib.util.spec_from_file_location("o2_pb_api", str(O2_HELPER))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def die(msg, code=2):
    print(f"[r3] FATAL: {msg}", file=sys.stderr, flush=True)
    sys.exit(code)


class Harness:
    def __init__(self, o2, perms, work):
        self.o2 = o2
        self.work = Path(work)
        self.pb_bin = perms["pb_bin"]
        self.sqlite_bin = perms["sqlite_bin"]
        self.core_collections = None
        self.collections = None
        self.pb_version = None
        self.inst = None

    # ---- 隔离实例 -------------------------------------------------------
    def data_dir(self):
        return str(self.work / "pb_data")

    def bootstrap(self):
        data = self.data_dir()
        hooks = self.work / "pb_hooks"
        mig = self.work / "pb_migrations"
        for d in (Path(data), hooks, mig):
            d.mkdir(parents=True, exist_ok=True)

        # 只放搜索 hook：搜索行为完全由它决定；其它 hook（限流/邮件/验证）
        # 与相关性无关，放进来只会引入噪声。
        shutil.copy2(REPO_ROOT / "pb_hooks" / "search_api.pb.js", hooks / "search_api.pb.js")

        # 阶段 1：空迁移目录 → 仅核心系统表
        inst = self.o2.PB(data)
        inst.start()
        inst.stop()
        self.core_collections = self.o2.count_collections(data)
        if self.core_collections < 1:
            die("核心建表失败：_collections 为空")

        # 阶段 2：挂仓库迁移
        for src in sorted((REPO_ROOT / "pb_migrations").glob("*.js")):
            shutil.copy2(src, mig / src.name)
        inst = self.o2.PB(data)
        inst.start()
        inst.stop()
        self.collections = self.o2.count_collections(data)
        if self.collections <= self.core_collections:
            die(f"仓库迁移未生效：{self.collections} <= {self.core_collections}")

        self.pb_version = subprocess.run(
            [self.pb_bin, "--version"], capture_output=True, text=True
        ).stdout.strip()

    # ---- 夹具写入 -------------------------------------------------------
    def seed(self):
        data = self.data_dir()
        self.o2.admin_create(data, "r3-admin@r3.invalid", "R3AdminPass!2345")

        inst = self.o2.PB(data)
        inst.start()
        self.inst = inst
        try:
            tok = inst.admin_token("r3-admin@r3.invalid", "R3AdminPass!2345")
            self.tok = tok

            def rec(collection, payload):
                return inst.post_json(f"/api/collections/{collection}/records", payload, tok)

            def mkpost(slug, title, content, status, published_at, excerpt=""):
                return rec("posts", {
                    "title": title,
                    "slug": slug,
                    "content": content,
                    "excerpt": excerpt,
                    "status": status,
                    "published_at": published_at,
                    "author": self.author_id,
                })

            self.author_id = rec("users", {
                "email": "r3-author@r3.invalid",
                "password": "R3AuthorPass!2345",
                "passwordConfirm": "R3AuthorPass!2345",
                "name": "R3 夹具作者",
                "role": "author",
                "verified": True,
            })["id"]

            ids = {}
            # 1) 标题精确命中（最旧）
            ids["OLD_EXACT"] = mkpost(
                OLD_SLUG, TERM,
                "<p>早期性能笔记，只讲理念，正文里没有那个关键词。</p>",
                "published", OLD_DATE, excerpt="早期性能笔记")["id"]

            # 2) 标题包含（比正文命中旧，比 OLD_EXACT 新）
            ids["TITLE_CONTAINS"] = mkpost(
                TITLE_CONTAINS_SLUG, f"{TERM}淘汰策略笔记",
                "<p>策略笔记正文，不含关键词本身之外的内容。</p>",
                "published", TITLE_CONTAINS_DATE, excerpt="淘汰策略")["id"]

            # 3) 12 篇仅正文命中的新文章
            ids["BODY"] = []
            for i in range(1, BODY_COUNT + 1):
                pid = mkpost(
                    f"r3-body-{i:02d}",
                    f"R3 正文命中样例 {i:02d}",
                    f"<p>第 {i} 篇：本文只在正文提到{TERM}这一个概念，标题与摘要都没有。</p>",
                    "published", body_date(i),
                    excerpt=f"正文命中样例第 {i} 篇")
                ids["BODY"].append(pid["id"])

            # 3b) 仅摘要命中（最新，用于验证「摘要包含 > 正文包含」不受发布时间影响）
            ids["EXCERPT_ONLY"] = mkpost(
                EXCERPT_SLUG, "R3 摘要命中样例",
                "<p>摘要命中样例正文，刻意不含查询词。</p>",
                "published", EXCERPT_DATE,
                excerpt=f"摘要里提到{TERM}这个概念的样例文章")["id"]

            # 4) 同分同发布时间的一对（用于稳定排序）
            ids["TIE"] = []
            attempt = 0
            while True:
                attempt += 1
                pair = [
                    mkpost(f"r3-tie-{attempt}-a", "R3 并发样例 A",
                           f"<p>正文提到{TIE_TERM}的第一个样例。</p>",
                           "published", TIE_DATE, excerpt="并发样例 A"),
                    mkpost(f"r3-tie-{attempt}-b", "R3 并发样例 B",
                           f"<p>正文提到{TIE_TERM}的第二个样例。</p>",
                           "published", TIE_DATE, excerpt="并发样例 B"),
                ]
                # 目标是让「插入顺序 / DAO 返回顺序」与「id DESC」不同：
                # 先插入较大的 id，则无论 DAO 对同 published_at 按 rowid ASC 还是
                # DESC 返回，结果都不可能是 id DESC，断言才是确定性的 RED。
                if pair[0]["id"] > pair[1]["id"]:
                    ids["TIE"] = [item["id"] for item in pair]
                    break
                for item in pair:
                    # DELETE 返回 204 无 body，不能用 inst.request（它会 json.loads）
                    dreq = urllib.request.Request(
                        inst._url(f"/api/collections/posts/records/{item['id']}"),
                        method="DELETE", headers={"Authorization": tok})
                    with urllib.request.urlopen(dreq, timeout=30) as dresp:
                        dresp.read()
                if attempt >= 8:
                    ids["TIE"] = [item["id"] for item in pair]
                    break

            # 5) 标题命中但草稿
            ids["DRAFT"] = mkpost(
                DRAFT_SLUG, f"{TERM}草稿：尚未发布",
                f"<p>草稿正文也提到{TERM}，但它绝不能被搜索到。</p>",
                "draft", "2027-01-01 00:00:00.000Z", excerpt="草稿")["id"]

            # 6) `%` / `_` / `\` 字面量守卫语料
            ids["PCT"] = mkpost(
                PCT_SLUG, "磁盘占用排查",
                "<p>磁盘占用 100% 已满的排查记录。</p>",
                "published", "2026-08-01 00:00:00.000Z", excerpt="磁盘排查")["id"]
            ids["UNDER_A"] = mkpost(
                UNDER_A_SLUG, "命名规范说明",
                "<p>命名规范 snake_case 写在正文里。</p>",
                "published", "2026-08-02 00:00:00.000Z", excerpt="命名规范")["id"]
            ids["UNDER_B"] = mkpost(
                UNDER_B_SLUG, "命名规范反例",
                "<p>命名规范 snakeXcase 是另一个词，不该被下划线查询命中。</p>",
                "published", "2026-08-03 00:00:00.000Z", excerpt="命名反例")["id"]
            ids["BS"] = mkpost(
                BS_SLUG, "转义路径示例",
                "<p>路径示例 a\\b 结束。</p>",
                "published", "2026-08-04 00:00:00.000Z", excerpt="转义示例")["id"]

            # 7) 标签 + post_tags
            tag = rec("tags", {"name": TAG_NAME, "slug": TAG_SLUG,
                               "description": "缓存相关文章"})
            ids["TAG"] = tag["id"]
            rec("post_tags", {"post_id": ids["OLD_EXACT"], "tag_id": ids["TAG"]})

            self.ids = ids
            return ids
        finally:
            pass  # 实例在 run() 里统一 stop

    # ---- 查询 -----------------------------------------------------------
    def search(self, q, limit, repeats=1):
        path = "/api/search?" + urllib.parse.urlencode({"q": q, "limit": limit})
        samples = []
        body = None
        for _ in range(max(1, repeats)):
            t0 = time.perf_counter()
            raw = self.inst.get(path)
            dt = (time.perf_counter() - t0) * 1000.0
            samples.append(dt)
            body = json.loads(raw)
        return {
            "url": path,
            "elapsed_ms_last": round(samples[-1], 2),
            "elapsed_ms_min": round(min(samples), 2),
            "elapsed_ms_p95": round(_p95(samples), 2),
            "samples": len(samples),
            "body": body,
        }

    def stop(self):
        if self.inst is not None:
            self.inst.stop()
            self.inst = None


def _p95(values):
    if len(values) == 1:
        return values[0]
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, int(round(0.95 * (len(ordered) - 1)))))
    return ordered[idx]


def rows_of(body):
    return [
        {
            "type": it.get("type"),
            "id": it.get("id"),
            "title": it.get("title"),
            "score": it.get("score"),
            "published_at": it.get("published_at"),
            "url": it.get("url"),
        }
        for it in (body.get("results") or [])
    ]


def main():
    pb_bin = os.environ.get("R3_PB_BIN") or os.environ.get("O2_PB_BIN") or DEFAULT_PB
    sqlite_bin = os.environ.get("R3_SQLITE3_BIN") or os.environ.get("O2_SQLITE3_BIN") or DEFAULT_SQLITE
    if not (os.access(pb_bin, os.X_OK)):
        die(f"PocketBase 不可执行：{pb_bin}（用 R3_PB_BIN 指定）")
    if not (os.access(sqlite_bin, os.X_OK)):
        die(f"sqlite3 不可执行：{sqlite_bin}（用 R3_SQLITE3_BIN 指定）")

    version_text = subprocess.run(
        [pb_bin, "--version"], capture_output=True, text=True
    ).stdout.strip()
    if REQUIRED_PB_VERSION not in version_text:
        die(
            f"真实基线门禁需要 PocketBase {REQUIRED_PB_VERSION}"
            f"（当前：{version_text or 'unknown'}）；此门禁不可跳过。"
            "用 R3_PB_BIN 指向 0.22.48 二进制，或运行 "
            "tests/recovery/o2-fetch-tools.sh 准备工具。"
        )

    os.environ["O2_PB_BIN"] = pb_bin
    os.environ["O2_SQLITE3_BIN"] = sqlite_bin

    o2 = load_o2()

    import tempfile
    work = Path(tempfile.mkdtemp(prefix="r3-search-", dir="/tmp"))
    h = Harness(o2, {"pb_bin": pb_bin, "sqlite_bin": sqlite_bin}, work)
    print(f"[r3] 隔离工作目录: {work}")
    print(f"[r3] PocketBase: {pb_bin}")
    try:
        h.bootstrap()
        print(f"[r3] PB 版本: {h.pb_version}")
        print(f"[r3] 迁移: 核心 {h.core_collections} -> 应用后 {h.collections} 个 collection")
        ids = h.seed()
        print(f"[r3] 夹具: {1 + 1 + BODY_COUNT + 1 + 2 + 1 + 4} 篇 posts（{BODY_COUNT} 篇正文命中"
              f" + 1 标题精确 + 1 标题包含 + 1 摘要命中 + 2 同分 + 1 草稿 + 4 字面量守卫）"
              f" + 1 tag + 1 post_tag")
        print(f"[r3] OLD_EXACT id={ids['OLD_EXACT']}  TITLE_CONTAINS id={ids['TITLE_CONTAINS']}"
              f"  EXCERPT_ONLY id={ids['EXCERPT_ONLY']}")
        print(f"[r3] TIE ids={ids['TIE']}  DRAFT id={ids['DRAFT']}")

        # 预热（首次请求会触发 goja 编译 hook）
        h.search(TERM, 10)

        out = {"checks": [], "queries": {}, "fixture": {
            "term": TERM, "tie_term": TIE_TERM,
            "old_exact": ids["OLD_EXACT"], "title_contains": ids["TITLE_CONTAINS"],
            "excerpt_only": ids["EXCERPT_ONLY"],
            "body_ids": ids["BODY"],
            "tie_ids": ids["TIE"],
            "draft_id": ids["DRAFT"], "tag_id": ids["TAG"],
            "counts": {
                "old_exact": 1, "title_contains": 1, "excerpt_only": 1, "body": BODY_COUNT,
                "tie": 2, "draft": 1, "literal_guards": 4,
                "tags": 1, "post_tags": 1,
                "total_posts": 1 + 1 + 1 + BODY_COUNT + 2 + 1 + 4,
                "matching_published_for_term": 1 + 1 + BODY_COUNT + 1,
                "expected_total_for_term": 1 + 1 + BODY_COUNT + 1 + 1,
            },
        }}

        def check(cid, kind, desc, ok, detail):
            out["checks"].append(
                {"id": cid, "kind": kind, "desc": desc, "ok": bool(ok), "detail": detail})
            print(f"[{kind}] {'PASS' if ok else 'FAIL'} {cid} — {desc} — {detail}")

        # ---- 主查询：q=缓存 limit=10（报告要求记录的改前结果集）----
        q10 = h.search(TERM, 10, repeats=20)
        out["queries"]["cache_limit10"] = q10
        rows10 = rows_of(q10["body"])
        ids10 = [r["id"] for r in rows10]
        print("\n[r3] === q=缓存 limit=10 结果（R3 实现）===")
        for i, r in enumerate(rows10, 1):
            print(f"  {i:2d}. score={r['score']} {r['type']:4s} {r['published_at']} {r['title']}")
        print(f"  响应字段: {sorted(q10['body'].keys())}")
        print(f"  total={q10['body'].get('total')} results={len(rows10)} "
              f"p95={q10['elapsed_ms_p95']}ms\n")

        check("R1-old-exact-present-at-limit10", "RED",
              "标题精确命中的旧文章必须出现在 limit=10 结果中",
              ids["OLD_EXACT"] in ids10,
              f"present={ids['OLD_EXACT'] in ids10}")
        head_title = rows10[0]["title"] if rows10 else None
        check("R2-old-exact-first-at-limit10", "RED",
              "标题精确命中的旧文章必须在 limit=10 结果中排第一",
              bool(ids10) and ids10[0] == ids["OLD_EXACT"],
              "head={!r}".format(head_title))

        # ---- q=缓存 limit=50：完整候选集与分级 ----
        q50 = h.search(TERM, 50, repeats=3)
        out["queries"]["cache_limit50"] = q50
        rows50 = rows_of(q50["body"])
        ids50 = [r["id"] for r in rows50]
        print("\n[r3] === q=缓存 limit=50 结果（R3 实现）===")
        for i, r in enumerate(rows50, 1):
            print(f"  {i:2d}. score={r['score']} {r['type']:4s} {r['published_at']} {r['title']}")

        idx_old = ids50.index(ids["OLD_EXACT"]) if ids["OLD_EXACT"] in ids50 else -1
        idx_contains = ids50.index(ids["TITLE_CONTAINS"]) if ids["TITLE_CONTAINS"] in ids50 else -1
        check("R3-title-exact-before-title-contains", "RED",
              "标题精确命中必须排在标题包含之前（分级：精确 > 包含 > 摘要 > 正文）",
              idx_old != -1 and (idx_contains == -1 or idx_old < idx_contains),
              f"old_index={idx_old} contains_index={idx_contains}")

        # 摘要级必须高于正文级：EXCERPT_ONLY 比全部 12 篇正文命中都新，
        # 若实现按发布时间先截取/排序，它会被混进正文级。
        idx_excerpt = ids50.index(ids["EXCERPT_ONLY"]) if ids["EXCERPT_ONLY"] in ids50 else -1
        idx_body_ids = [ids50.index(bid) for bid in ids["BODY"] if bid in ids50]
        idx_first_body = min(idx_body_ids) if idx_body_ids else -1
        check("G-excerpt-before-body", "GUARD",
              "摘要命中（最新）必须排在所有正文命中之前（摘要包含 > 正文包含）",
              idx_excerpt != -1 and idx_first_body != -1 and idx_excerpt < idx_first_body,
              f"excerpt_index={idx_excerpt} first_body_index={idx_first_body}")

        check("G-draft-absent", "GUARD",
              "status=draft 的文章在任何查询中都不出现", ids["DRAFT"] not in ids50,
              f"draft_present={ids['DRAFT'] in ids50}")

        tag_in50 = any(r["id"] == ids["TAG"] for r in rows50)
        check("G-tag-present-at-limit50", "GUARD",
              "匹配标签在 limit=50 中出现（槽位规则由实现定义）", tag_in50,
              f"tag_present={tag_in50}")

        tag_pos50 = next((i + 1 for i, r in enumerate(rows50) if r["id"] == ids["TAG"]), None)
        tag_pos10 = next((i + 1 for i, r in enumerate(rows10) if r["id"] == ids["TAG"]), None)

        # 标签槽位契约：全部匹配文章之后；文章已占满 limit 时不占名额。
        last_post_index50 = max((i for i, r in enumerate(rows50) if r["type"] == "post"), default=-1)
        tag_index50 = next((i for i, r in enumerate(rows50) if r["id"] == ids["TAG"]), None)
        check("G-tag-after-all-posts", "GUARD",
              "匹配标签必须排在全部匹配文章之后（槽位规则可测）",
              tag_index50 is not None and tag_index50 > last_post_index50,
              f"tag_index={tag_index50} last_post_index={last_post_index50}")

        check("G-tag-absent-when-posts-fill-limit", "GUARD",
              "limit=10 且匹配文章 ≥10 时标签不占文章名额（标签只在剩余名额出现）",
              tag_pos10 is None,
              f"tag_position_limit10={tag_pos10} posts_matched={out['fixture']['counts']['matching_published_for_term']}")

        expected_total = out["fixture"]["counts"]["expected_total_for_term"]
        check("G-total-full-match", "GUARD",
              "total 必须是完整匹配数（发布态文章 + 标签），不随 limit 截断",
              q10["body"].get("total") == expected_total
              and q50["body"].get("total") == expected_total,
              f"total10={q10['body'].get('total')} total50={q50['body'].get('total')} expected={expected_total}")

        check("G-total-not-results-length", "GUARD",
              "limit 截断时 total 不得退化为 results 长度",
              q10["body"].get("total") != len(rows10),
              f"total={q10['body'].get('total')} results_len={len(rows10)}")

        out["observations"] = {
            "tag_position_limit10": tag_pos10,
            "tag_position_limit50": tag_pos50,
            "total_limit10": q10["body"].get("total"),
            "results_len_limit10": len(rows10),
            "total_limit50": q50["body"].get("total"),
            "matched_posts_published": 1 + 1 + BODY_COUNT + 1,
            "expected_total": expected_total,
            "tie_insertion_order": ids["TIE"],
            "response_keys": sorted(q10["body"].keys()),
            "short_query_response_keys": sorted(h.search("缓", 10)["body"].keys()),
        }

        # 稳定性：三次同样的 limit=50 查询顺序必须一致
        seqs = [ids50]
        for _ in range(2):
            seqs.append([r["id"] for r in rows_of(h.search(TERM, 50)["body"])])
        stable = all(s == seqs[0] for s in seqs)
        check("G-order-stable-across-repeats", "GUARD",
              "同一查询重复执行顺序一致（不稳定会让前端分页/去重抖动）", stable,
              f"repeats={len(seqs)} identical={stable}")

        # ---- 同分同发布时间稳定排序：q=并发 limit=50 ----
        qt = h.search(TIE_TERM, 50)
        out["queries"]["tie_limit50"] = qt
        rows_t = rows_of(qt["body"])
        tie_ids_ret = [r["id"] for r in rows_t]
        want = sorted(ids["TIE"], reverse=True)  # id DESC
        check("R4-tie-break-published-at-desc-id-desc", "RED",
              "同分同 published_at 的记录必须按 id DESC 稳定排序",
              tie_ids_ret == want,
              f"got={tie_ids_ret} want(id desc)={want}")

        # ---- 字面量 / 注入守卫（2026-11-16 渗透测试 #29 语义）----
        probes = [
            ("G-literal-percent-wildcard", "%%", 0,
             "q=%% 不得退化为全表通配（应 0 条）"),
            ("G-literal-underscore-wildcard", "__", 0,
             "q=__ 不得退化为任意两字符通配（应 0 条）"),
            ("G-short-query", "%", 0,
             "不足 2 字符直接返回空"),
            ("G-double-quote-no-500", '缓存"', 0,
             "含双引号不得破坏 filter 字符串（不得 500）"),
            ("G-backslash-no-500", "\\\\", 0,
             "含反斜杠不得破坏 filter 字符串（不得 500）"),
        ]
        for cid, probe, expect_len, desc in probes:
            r = h.search(probe, 10)
            body = r["body"]
            got = len(body.get("results") or [])
            out["queries"][cid] = r
            check(cid, "GUARD", desc, got == expect_len and "error" not in body,
                  f"http_ok results={got} expected={expect_len} body={json.dumps(body, ensure_ascii=False)[:160]}")

        r = h.search("snake_case", 10)
        out["queries"]["underscore_literal"] = r
        got_ids = [x["id"] for x in (r["body"].get("results") or [])]
        check("G-underscore-literal-exact", "GUARD",
              "q=snake_case 只命中含下划线的文章，不命中 snakeXcase（_ 不是通配符）",
              got_ids == [ids["UNDER_A"]],
              f"got={got_ids} under_a={ids['UNDER_A']} under_b(should be absent)={ids['UNDER_B']}")

        r = h.search("a\\b", 10)
        out["queries"]["backslash_literal"] = r
        got_ids = [x["id"] for x in (r["body"].get("results") or [])]
        check("G-backslash-literal", "GUARD",
              "q=a\\b 命中含字面反斜杠的文章（真实 ESCAPE 语义，不 500）",
              got_ids == [ids["BS"]], f"got={got_ids} bs={ids['BS']}")

        r = h.search(TERM, 10)
        check("G-chinese-two-char", "GUARD",
              "中文两字子串 q=缓存 能命中（子串语义不退化）",
              len(r["body"].get("results") or []) > 0,
              f"results={len(r['body'].get('results') or [])}")

        r = h.search("zzzzzz", 10, repeats=20)
        out["queries"]["no_hit"] = r
        check("G-no-hit", "GUARD", "未命中词返回空结果且 total=0",
              len(r["body"].get("results") or []) == 0 and r["body"].get("total") == 0,
              f"body={json.dumps(r['body'], ensure_ascii=False)[:120]}")

        # ---- 性能样本：常见词 / 稀有词 / 未命中词（小夹具，仅作实现回归基线）----
        rare_perf = h.search("snake_case", 10, repeats=20)
        out["queries"]["perf_rare_limit10"] = rare_perf
        out["observations"]["perf"] = {
            "samples_per_query": 20,
            "common_term_limit10_p95_ms": q10["elapsed_ms_p95"],
            "common_term_limit10_min_ms": q10["elapsed_ms_min"],
            "rare_term_limit10_p95_ms": rare_perf["elapsed_ms_p95"],
            "miss_term_limit10_p95_ms": r["elapsed_ms_p95"],
            "miss_term_limit10_min_ms": r["elapsed_ms_min"],
            "fixture_posts": out["fixture"]["counts"]["total_posts"],
            "note": "夹具规模小，仅用于实现前后同机对比；生产数据量 P95 需另测",
        }

        # ---- 汇总 ----
        red = [c for c in out["checks"] if c["kind"] == "RED" and not c["ok"]]
        guard_fail = [c for c in out["checks"] if c["kind"] == "GUARD" and not c["ok"]]
        out["pb_version"] = h.pb_version
        out["work_dir"] = str(work)
        out["red_count"] = len(red)
        out["red_ids"] = [c["id"] for c in red]
        out["guard_failures"] = [c["id"] for c in guard_fail]

        report_path = work / "r3-results.json"
        report_path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")

        print("\n[r3] === 汇总 ===")
        print(f"  PB 版本: {h.pb_version}")
        print(f"  RED（相关性预期失败）: {len(red)} -> {[c['id'] for c in red]}")
        print(f"  GUARD 失败: {len(guard_fail)} -> {[c['id'] for c in guard_fail]}")
        print(f"  tag 位置: limit10={out['observations']['tag_position_limit10']} "
              f"limit50={out['observations']['tag_position_limit50']}")
        print(f"  total/len: limit10={out['observations']['total_limit10']}"
              f"/{out['observations']['results_len_limit10']} "
              f"limit50={out['observations']['total_limit50']}"
              f"/{len(rows50)}；发布态命中文章应为 "
              f"{out['observations']['matched_posts_published']} 篇；total 期望 "
              f"{out['observations']['expected_total']}")
        print(f"  p95: q=缓存 limit10 {q10['elapsed_ms_p95']}ms；"
              f"稀有词 {out['observations']['perf']['rare_term_limit10_p95_ms']}ms；"
              f"未命中 {out['observations']['perf']['miss_term_limit10_p95_ms']}ms")
        print(f"  JSON 结果: {report_path}")
        print(f"  隔离实例数据目录: {work}/pb_data（已停止，可删除）")

        if red:
            print("\n[r3] 结论: RED（当前实现未达到 R3 相关性契约，可作为实现阶段的门禁）")
            return 1
        if guard_fail:
            print("\n[r3] 结论: GUARD 失败（既有安全语义被破坏，需先修）")
            return 1
        print("\n[r3] 结论: GREEN（R3 契约已满足）")
        return 0
    finally:
        h.stop()


if __name__ == "__main__":
    sys.exit(main())
