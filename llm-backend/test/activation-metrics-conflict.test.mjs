/**
 * 文件说明：激活指标 upsert 的 ON CONFLICT 列集合必须与实际主键一致。
 *
 * 006 建表时主键是 5 列，007 迁移把它改成了 6 列（多了 school_system_type），
 * 但 registry 的 upsert 语句没跟着改。PostgreSQL 的 ON CONFLICT 推断要求列集合与某个
 * 唯一索引**完全一致**，于是 POST /api/v1/scripts/activation-events 每次都抛 42P10：
 * 客户端激活与失败指标一条都落不了库，管理端的灰度健康度永远是 0，
 * 也就无从判断一个 canary 该不该转正。
 *
 * 这个用例直接比对「迁移里的主键」与「代码里发出的 ON CONFLICT」，所以将来任何一边
 * 单独改动都会被拦下，而不只是把当下这一次修好。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { registerRegistryRoutes } from "../dist/registry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, "../migrations");

/** 从迁移文件里取出 script_activation_metrics 最终的主键列。 */
function readPrimaryKeyColumns() {
  const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
  let columns = null;
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    // 建表时的 PRIMARY KEY(...) 与后续 ADD CONSTRAINT ... PRIMARY KEY(...) 都要吃到，
    // 后出现的覆盖先出现的，与迁移按文件名顺序执行的语义一致。
    const pattern = /script_activation_metrics[\s\S]*?PRIMARY KEY\s*\(([^)]+)\)|PRIMARY KEY\s*\(\s*(metric_date[^)]+)\)/g;
    let match = pattern.exec(sql);
    while (match) {
      const captured = match[1] || match[2];
      if (captured && captured.includes("release_id")) {
        columns = captured.split(",").map((item) => item.trim()).filter(Boolean);
      }
      match = pattern.exec(sql);
    }
  }
  return columns;
}

/** 捕获 registry 在处理激活事件时发出的 upsert 语句。 */
async function captureUpsertSql() {
  const calls = [];
  const app = Fastify();
  await registerRegistryRoutes(app, {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("FROM script_releases") && sql.includes("release_id = $1")) {
        return {
          rowCount: 1,
          rows: [
            {
              release_id: "rel-main",
              target_type: "parser",
              category: "parsers",
              name: "zhengfang.js",
              school_system_types_json: ["ZF"],
              school_ids_json: []
            }
          ]
        };
      }
      return { rowCount: 0, rows: [] };
    }
  });

  const response = await app.inject({
    method: "POST",
    url: "/api/v1/scripts/activation-events",
    payload: {
      releaseId: "rel-main",
      schoolId: "school-a",
      schoolSystemType: "ZF",
      eventType: "activated"
    }
  });
  await app.close();
  return { response, calls };
}

test("激活指标 upsert 的 ON CONFLICT 列与迁移里的主键完全一致", async () => {
  const primaryKey = readPrimaryKeyColumns();
  assert.ok(primaryKey, "未能从迁移文件中解析出 script_activation_metrics 的主键");
  assert.ok(
    primaryKey.includes("school_system_type"),
    `007 迁移已把 school_system_type 纳入主键，解析结果却是 ${primaryKey.join(", ")}`
  );

  const { response, calls } = await captureUpsertSql();
  assert.equal(response.statusCode, 202);

  const upsert = calls.find((call) => call.sql.includes("INSERT INTO script_activation_metrics"));
  assert.ok(upsert, "未发出激活指标 upsert 语句");

  const conflict = /ON CONFLICT\s*\(([^)]+)\)/.exec(upsert.sql);
  assert.ok(conflict, "激活指标 upsert 缺少 ON CONFLICT 子句");
  const conflictColumns = conflict[1].split(",").map((item) => item.trim()).filter(Boolean);

  assert.deepEqual(
    [...conflictColumns].sort(),
    [...primaryKey].sort(),
    "ON CONFLICT 列集合与主键不一致，PostgreSQL 会抛 42P10 让整条激活指标链路失效"
  );
});
