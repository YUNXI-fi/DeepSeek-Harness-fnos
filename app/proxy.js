#!/usr/bin/env node
// ============================================================
// deepseekharness fnOS 统一网关代理
//
// dsh 只支持 TCP 监听（127.0.0.1:3080），而 fnOS 统一网关要求
// 应用通过 unix socket 暴露（ui/config 的 gatewaySocket）。
// 本脚本：
//   1. 监听 unix socket（deepseekharness.sock）
//   2. 把网关转发的请求剥掉 gatewayPrefix（/app/deepseekharness）
//      后转发到 127.0.0.1:3080
//   3. 重写响应中的绝对路径（/assets、/plugins、/api、/favicon
//      等）加上 gatewayPrefix，保证浏览器从网关前缀加载资源
//   4. 以 loopback 身份转发（Host=127.0.0.1:3080 + 移除浏览器
//      Origin/Sec-Fetch-* 标记）：dsh 的配置域 API
//      （settings.* / credentials.* 等）是 loopback-same-origin
//      特权方法，即使配置 --trusted-host 也只接受 loopback 请求；
//      本代理是本机进程，等价于本机 curl，属于 loopback 信任域。
//      认证由 fnOS 统一网关负责（iframe 需登录态）。
//   5. 支持 WebSocket upgrade 透传
//
// 用法: node proxy.js <socketPath> <gatewayPrefix> <target>
// ============================================================
const http = require("http");
const net = require("net");
const fs = require("fs");

const SOCKET_PATH = process.argv[2];
const GATEWAY_PREFIX = (process.argv[3] || "/app/deepseekharness").replace(/\/+$/, "");
const TARGET = process.argv[4] || "127.0.0.1:3080";
const [TARGET_HOST, TARGET_PORT] = TARGET.split(":");

// 需要重写为带前缀的绝对路径前缀（按长度降序避免部分匹配）
const REWRITE_PREFIXES = ["/assets/", "/plugins/", "/api/", "/favicon", "/manifest", "/icons/"];

// crypto.randomUUID polyfill：HTTP（非安全上下文）下浏览器不提供该 API，
// dsh 前端的 RpcId/MessageId 依赖它。用 crypto.getRandomValues 实现 UUID v4。
const RANDOM_UUID_POLYFILL = `<script>
;(function () {
  var g = typeof globalThis !== "undefined" ? globalThis : window;
  var c = g.crypto;
  if (!c) { try { c = g.crypto = {}; } catch (e) { c = {}; } }
  if (typeof c.randomUUID !== "function" && typeof c.getRandomValues === "function") {
    c.randomUUID = function () {
      var b = c.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      var h = "";
      for (var i = 0; i < 16; i++) {
        if (i === 4 || i === 6 || i === 8 || i === 10) h += "-";
        h += (b[i] < 16 ? "0" : "") + b[i].toString(16);
      }
      return h;
    };
  }
})();
</script>`;

// 浏览器标记头：转发时移除，让 dsh 把本代理当作 loopback 非浏览器客户端
const STRIP_HEADERS = new Set([
  "origin",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-full-version-list",
  "sec-ch-prefers-color-scheme",
  "sec-ch-viewport-width",
  "referer",
  "x-requested-with",
]);

function rewriteBody(body) {
  let out = body;
  // CHANNEL_PATTERN 正则改为允许多段路径（/^\/[\w./-]+$/）
  out = out.split("/^\\/[A-Za-z0-9._~-]+$/").join("/^\\/[\\w./-]+$/");
  for (const p of REWRITE_PREFIXES) {
    // 匹配 "…(/assets/…)" 前面是引号/括号/空格等边界
    out = out.split(`"${p}`).join(`"${GATEWAY_PREFIX}${p}`);
    out = out.split(`'${p}`).join(`'${GATEWAY_PREFIX}${p}`);
    out = out.split(`(${p}`).join(`(${GATEWAY_PREFIX}${p}`);
    out = out.split(` ${p}`).join(` ${GATEWAY_PREFIX}${p}`);
    out = out.split(`\`${p}`).join(`\`${GATEWAY_PREFIX}${p}`);
    out = out.split(`=${p}`).join(`=${GATEWAY_PREFIX}${p}`);
  }
  // 变量赋值形式的 /api 字面量（如 API_PATH = "/api"）加前缀；
  // 只匹配引号/模板串后紧跟的 /api，避免误伤 /api-remotes 等标识符
  out = out.replace(/(["'`])\/api(?=(["'`])|\/|\?)/g, `$1${GATEWAY_PREFIX}/api`);
  // 清理：避免重复前缀
  out = out.split(`${GATEWAY_PREFIX}${GATEWAY_PREFIX}`).join(GATEWAY_PREFIX);
  // 注入 crypto.randomUUID polyfill（HTTP 非安全上下文下浏览器无此 API，
  // dsh 前端 mintRpcId 依赖它，缺失会导致 RPC 全部失败）
  if (/<html/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, (m, attrs) =>
      `<head${attrs}>${RANDOM_UUID_POLYFILL}`
    );
  }
  return out;
}

function stripPrefix(pathname) {
  if (pathname === GATEWAY_PREFIX) return "/";
  if (pathname.startsWith(GATEWAY_PREFIX + "/")) {
    return pathname.slice(GATEWAY_PREFIX.length);
  }
  return pathname;
}

// 构造转发请求头：loopback Host + 移除浏览器标记
// 注意：upgrade/WebSocket 请求不能强制 connection:close，需保留 Upgrade 语义
function buildHeaders(origHeaders, { upgrade = false } = {}) {
  const h = { ...origHeaders };
  for (const name of STRIP_HEADERS) delete h[name];
  h.host = `${TARGET_HOST}:${TARGET_PORT}`;
  if (!upgrade) h.connection = "close";
  return h;
}

const server = http.createServer((req, res) => {
  const targetPath = stripPrefix(req.url.split("?")[0]) + (req.url.includes("?") ? "?" + req.url.split("?")[1] : "");
  const proxyReq = http.request(
    {
      host: TARGET_HOST,
      port: parseInt(TARGET_PORT, 10),
      method: req.method,
      path: targetPath,
      headers: buildHeaders(req.headers),
    },
    (proxyRes) => {
      const ctype = (proxyRes.headers["content-type"] || "").toString();
      const isText = /text\/|javascript|json|xml/.test(ctype);
      const chunks = [];
      proxyRes.on("data", (c) => chunks.push(c));
      proxyRes.on("end", () => {
        let body = Buffer.concat(chunks);
        if (isText && body.length < 20 * 1024 * 1024) {
          body = Buffer.from(rewriteBody(body.toString("utf8")), "utf8");
        }
        const headers = { ...proxyRes.headers };
        delete headers["content-length"];
        res.writeHead(proxyRes.statusCode, headers);
        res.end(body);
      });
    }
  );
  proxyReq.on("error", (e) => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end(`proxy error: ${e.message}`);
  });
  req.pipe(proxyReq);
});

// WebSocket / upgrade 透传（同样剥前缀 + loopback 头）
server.on("upgrade", (req, socket, head) => {
  const targetPath = stripPrefix(req.url.split("?")[0]) + (req.url.includes("?") ? "?" + req.url.split("?")[1] : "");
  const proxySocket = net.connect(parseInt(TARGET_PORT, 10), TARGET_HOST, () => {
    const headers = buildHeaders(req.headers, { upgrade: true });
    proxySocket.write(
      `${req.method} ${targetPath} HTTP/1.1\r\n` +
        Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n") +
        "\r\n\r\n"
    );
    if (head && head.length) proxySocket.write(head);
  });
  proxySocket.on("error", () => socket.destroy());
  socket.on("error", () => proxySocket.destroy());
  socket.pipe(proxySocket);
  proxySocket.pipe(socket);
});

fs.unlinkSyncSafe = (p) => { try { fs.unlinkSync(p); } catch (e) {} };
fs.unlinkSyncSafe(SOCKET_PATH);
server.listen(SOCKET_PATH, () => {
  try { fs.chmodSync(SOCKET_PATH, 0o777); } catch (e) {}
  console.log(`dsh gateway proxy listening on ${SOCKET_PATH} (prefix=${GATEWAY_PREFIX}, target=${TARGET})`);
});
