// fixture server for tests/host-smoke.ps1: serves one small page on 127.0.0.1 (a free port) and
// prints JSON lines on stdout: {"port":N} once listening, then {"report":{...}} for every /report
// request the page makes. Never the companion: nothing here opens a shell or reads config.json.
//   node companion/helper/tests/smoke-server.mjs
import http from 'node:http';

// the page reports whether the injected script gave it the token (never the url), sends one
// message that is not a menu request (the host must ignore it) and tries to leave its origin
// (the host must block it)
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:transparent}
#box{position:absolute;left:40px;top:40px;width:200px;height:120px;background:#d02020}</style></head>
<body><div id="box"></div><script>
const cfg = window.HUD_CONFIG || {};
fetch('/report?' + new URLSearchParams({ token: String(cfg.token === 'smoketoken'), port: String(cfg.port), search: location.search }));
window.chrome.webview.postMessage({ t: 'smoke' });
setTimeout(() => { location.href = 'http://localhost:' + location.port + '/elsewhere'; }, 800);
</script></body></html>`;

/**
 * Answers the fixture page and its report requests; everything else is a 404.
 *
 * @param {http.IncomingMessage} req - the request
 * @param {http.ServerResponse} res - the response
 * @returns {void}
 */
function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }
  if (url.pathname === '/report') {
    console.log(JSON.stringify({ report: Object.fromEntries(url.searchParams) }));
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
}

const server = http.createServer(handle);
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
