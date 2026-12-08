import cors from "npm:cors-anywhere@0.4.4";

const origin = Deno.env.get("CORS_ORIGIN") || "http://localhost:5173";
const port = 42837;
const server = cors.createServer({
  handleInitialRequest(request, response) {
    const caller = request.headers.origin;
    if (caller === origin || /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(caller)) {
      return false;
    }
    response.writeHead(403);
    response.end("Origin is not allowed");
    return true;
  },
  removeHeaders: ["cookie", "cookie2", "authorization"],
});

// The app sends an encoded query parameter; CORS Anywhere expects a raw URL path.
server.prependListener("request", (request) => {
  const params = new URLSearchParams(request.url.slice(1));
  const source = params.get("url");
  request.url = "/" + (source || "");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Image proxy: http://127.0.0.1:${port}/?url={url}`);
});
