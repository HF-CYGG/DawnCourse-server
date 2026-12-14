/** 文件说明：从实际配置检查公网静态路径与运维流日志边界，无需启动代理。 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";

const config = readFileSync(new URL("../nginx.conf", import.meta.url), "utf8");
const locations = [...config.matchAll(/^ {4}location (.+?) \{\r?\n([\s\S]*?)^ {4}\}/gm)]
  .map(([, selector, body]) => ({ selector, body }));

/** 对本配置使用的精确、正则和普通前缀 location 模拟优先级。 */
function staticRoute(requestPath) {
  const pathname = new URL(requestPath, "http://fixture.invalid").pathname;
  const path = posix.normalize(decodeURIComponent(pathname));
  const exact = locations.find(({ selector }) => selector === `= ${path}`);
  if (exact) return exact;
  for (const route of locations) {
    if (!route.selector.startsWith("~ ")) continue;
    if (new RegExp(route.selector.slice(2)).test(path)) return route;
  }
  return locations.filter(({ selector }) => path.startsWith(selector))
    .sort((left, right) => right.selector.length - left.selector.length)[0];
}

test("SSE 保留精确流代理，访问日志按 URI 跳过并禁写含查询串的错误日志", () => {
  const stream = staticRoute("/api/v1/admin/events?streamToken=fixture-secret");
  assert.equal(stream.selector, "= /api/v1/admin/events");
  assert.match(stream.body, /proxy_pass http:\/\/\$llm_backend_upstream;/);
  assert.match(stream.body, /proxy_buffering off;/);
  assert.match(stream.body, /error_log \/dev\/null;/);
  assert.match(config, /map \$uri \$log_request \{\s+default 1;\s+\/api\/v1\/admin\/events 0;\s+\}/);
  assert.match(config, /access_log \/shared\/parsers\/nginx_access\.log combined if=\$log_request;/);
  assert.match(config, /error_log \/shared\/parsers\/nginx_error\.log warn;/);
  assert.equal(staticRoute("/api/v1/admin/events/token").selector, "/api/v1/");
  assert.equal(staticRoute("/api/v1/scripts/manifest").selector, "/api/v1/");
});

test("实际发布的脚本和签名保留原路径与回退，学校目录仅使用公开静态根", () => {
  for (const category of ["parsers", "js", "runtime"]) {
    const directory = new URL(`../html/scripts/${category}/`, import.meta.url);
    const names = readdirSync(directory).filter((name) => /\.(?:js|meta\.json)$/.test(name));
    assert.ok(names.length > 0);
    for (const name of names) {
      const route = staticRoute(`/scripts/${category}/${name}`);
      assert.match(route.body, /disable_symlinks on;/, name);
      if (category === "runtime") {
        assert.match(route.body, /try_files \$uri =404;/, name);
        assert.doesNotMatch(route.body, /\/shared\/parsers/);
      } else {
        assert.match(route.body,
          /try_files \/shared\/parsers\/\$script_file \/usr\/share\/nginx\/html\/scripts\/\$script_category\/\$script_file =404;/, name);
      }
      assert.ok(readFileSync(new URL(name, directory)).length > 0);
    }
  }
  for (const name of ["directory.json", "upstream-v1.json"]) {
    const route = staticRoute(`/scripts/school-directory/${name}`);
    assert.match(route.body, /try_files \$uri =404;/);
    assert.doesNotMatch(route.body, /\/shared\/parsers/);
  }
  const versionRoute = staticRoute("/version.json");
  assert.equal(versionRoute.selector, "= /version.json");
  assert.match(versionRoute.body, /disable_symlinks on;/);
  assert.match(
    versionRoute.body,
    /try_files \/shared\/parsers\/app_version\.json \/usr\/share\/nginx\/html\/version\.json =404;/
  );
  assert.equal(staticRoute("/download/").selector, "/download/");
});

test("私有日志与非发布文件即使经公开路径和编码也进入 404 分支", () => {
  const paths = [
    "/scripts/parsers/nginx_access.log",
    "/scripts/js/nginx_error.log",
    "/scripts/parsers/llm-backend%2elog",
    "/scripts/parsers/metrics/school_metrics.txt",
    "/scripts/parsers/keys/script_sign_private.pem",
    "/scripts/js/..hidden.js",
    "/scripts/runtime/llm-backend.log",
    "/scripts/school-directory/nginx_access.log",
    "/scripts/parsers/private.json",
    "/scripts/school-directory/%2e%2e%2fjs%2fnginx_error.log"
  ];
  for (const path of paths) {
    assert.equal(staticRoute(path).selector, "/scripts/", path);
    assert.match(staticRoute(path).body, /return 404;/);
  }
});
