import cors from "cors-anywhere";

const port = 42837;
const server = cors.createServer({
  removeHeaders: ["cookie", "cookie2", "authorization"],
});

// The app sends an encoded query parameter; CORS Anywhere expects a raw URL path.
server.prependListener("request", (request) => {
  const params = new URLSearchParams(request.url.slice(1));
  const source = params.get("url");
  request.url = "/" + (source || "");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Media proxy: http://127.0.0.1:${port}/?url={url}`);
});
