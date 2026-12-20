import {createServer} from "node:http";
import {readFile} from "node:fs/promises";

const port = Number(process.env.PORT || 4173);
const host = "127.0.0.1";
const page = new URL("./dist/index.html", import.meta.url);
createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  if (!["GET","HEAD"].includes(req.method) || !["/","/index.html"].includes(path)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(page);
    res.writeHead(200, {"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY"});
    res.end(data);
  } catch {
    res.writeHead(503).end("Run npm run build:web");
  }
}).listen(port, host, () => console.log(`Holt http://${host}:${port}/`));
