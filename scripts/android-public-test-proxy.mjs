import net from "node:net";

const listenPort = Number(process.env.FANGCUN_TEST_PROXY_PORT ?? 8_888);
const expectedAuthority = process.env.FANGCUN_PUBLIC_AUTHORITY
  ?? "relay.example.com:18443";
const upstreamHost = process.env.FANGCUN_CADDY_HOST ?? "192.168.1.20";
const upstreamPort = Number(process.env.FANGCUN_CADDY_PORT ?? 443);
const fallbackProxyHost = process.env.FANGCUN_FALLBACK_PROXY_HOST ?? "127.0.0.1";
const fallbackProxyPort = Number(process.env.FANGCUN_FALLBACK_PROXY_PORT ?? 7_890);
const listenHost = process.env.FANGCUN_TEST_PROXY_HOST ?? "127.0.0.1";

const server = net.createServer((client) => {
  client.once("data", (request) => {
    const firstLine = request.toString("latin1").split("\r\n", 1)[0] ?? "";
    if (process.env.FANGCUN_TEST_PROXY_TRACE === "1") console.log(firstLine);
    const match = /^CONNECT ([^ ]+) HTTP\/1\.[01]$/u.exec(firstLine);
    if (match?.[1]?.toLowerCase() !== expectedAuthority.toLowerCase()) {
      const fallback = net.connect(fallbackProxyPort, fallbackProxyHost, () => {
        fallback.write(request);
        fallback.pipe(client);
        client.pipe(fallback);
      });
      fallback.on("error", () => client.destroy());
      client.on("error", () => fallback.destroy());
      return;
    }
    const upstream = net.connect(upstreamPort, upstreamHost, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", (error) => {
      if (process.env.FANGCUN_TEST_PROXY_TRACE === "1") console.error(error.message);
      client.destroy();
    });
    client.on("error", () => upstream.destroy());
  });
});

server.listen(listenPort, listenHost, () => {
  console.log(`Android public-path test proxy listening on ${listenHost}:${listenPort}`);
});
