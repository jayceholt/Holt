import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

const port = Number(process.env.PORT || 4174);
const index = new URL("./dist/index.html", import.meta.url);

const server = createServer(async (request, response) => {
  const path = request.url.split("?")[0];
  if (path !== "/" && path !== "/index.html") {
    response.writeHead(404).end("Not found");
    return;
  }
  try {
    const html = await readFile(index);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  } catch (error) {
    console.error(error);
    response.writeHead(500).end("Unable to read index.html");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}/`);
});
