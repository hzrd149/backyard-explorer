import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fetchMediaBytes,
  forgetMediaOrigin,
  validProxyTemplate,
} from "../src/services/MediaCorsProxy";
import { getConfig } from "../src/services/ConfigService";

vi.mock("../src/services/ConfigService", () => ({ getConfig: vi.fn() }));
const template = "https://proxy.example/?url={url}";
const origin = "https://images.example";
const first = `${origin}/one?a=1&b=2`;
const second = `${origin}/two.mp4`;
const failure = new TypeError("Failed to fetch");

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
  });
  vi.mocked(getConfig).mockReturnValue({ corsProxyTemplate: template });
});
afterEach(() => {
  forgetMediaOrigin(origin);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("only accepts a single placeholder at a fixed HTTP endpoint", () => {
  expect(validProxyTemplate(template)).toBe(true);
  for (const invalid of [
    "https://{url}/",
    "https://proxy.example/",
    "file:///{url}",
    template + "{url}",
    "https://proxy.example/#{url}",
  ])
    expect(validProxyTemplate(invalid)).toBe(false);
});

it("learns after one successful fallback and retries direct access after a week", async () => {
  vi.useFakeTimers();
  const request = vi.fn(async (url: string) => {
    if (url.startsWith(origin)) throw failure;
    return new Response("bytes");
  });
  for (const url of [first, first, second, first])
    await fetchMediaBytes(url + "#fragment", undefined, request);
  const proxy = (url: string) =>
    template.replace("{url}", encodeURIComponent(url));
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    first + "#fragment",
    proxy(first),
    proxy(first),
    proxy(second),
    proxy(first),
  ]);
  vi.advanceTimersByTime(8 * 24 * 3600_000);
  request.mockResolvedValue(new Response("now readable"));
  await fetchMediaBytes(first, undefined, request);
  await fetchMediaBytes(second, undefined, request);
  expect(request.mock.calls.slice(-2)).toEqual([
    [first, expect.anything()],
    [second, expect.anything()],
  ]);
});

it("returns to direct reads when a learned origin works and the proxy is offline", async () => {
  const request = vi.fn()
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(new Response("image"))
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(new Response("video"))
    .mockResolvedValueOnce(new Response("audio"));
  const third = `${origin}/three.mp3`;
  for (const url of [first, second, third])
    await fetchMediaBytes(url, undefined, request);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    first,
    template.replace("{url}", encodeURIComponent(first)),
    template.replace("{url}", encodeURIComponent(second)),
    second,
    third,
  ]);
});

it("does not retry HTTP errors, cancellations or disabled requests", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockRejectedValue(failure);
  expect((await fetchMediaBytes(first, undefined, request)).status).toBe(404);
  await expect(
    fetchMediaBytes(first, AbortSignal.abort(), request),
  ).rejects.toBe(failure);
  vi.mocked(getConfig).mockReturnValue({});
  await expect(fetchMediaBytes(first, undefined, request)).rejects.toBe(
    failure,
  );
  expect(request).toHaveBeenCalledTimes(3);
});
