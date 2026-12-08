import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fetchImageBytes,
  forgetImageOrigin,
  validProxyTemplate,
} from "../src/services/ImageCorsProxy";
import { getConfig } from "../src/services/ConfigService";

vi.mock("../src/services/ConfigService", () => ({ getConfig: vi.fn() }));
const template = "https://proxy.example/?url={url}";
const origin = "https://images.example";
const first = `${origin}/one?a=1&b=2`;
const second = `${origin}/two`;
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
  forgetImageOrigin(origin);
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

it("learns after two distinct fallback successes and periodically retries direct access", async () => {
  vi.useFakeTimers();
  const request = vi.fn(async (url: string) => {
    if (url.startsWith(origin)) throw failure;
    return new Response("bytes");
  });
  for (const url of [first, first, second, first])
    await fetchImageBytes(url + "#fragment", undefined, request);
  const proxy = (url: string) =>
    template.replace("{url}", encodeURIComponent(url));
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    first + "#fragment",
    proxy(first),
    first + "#fragment",
    proxy(first),
    second + "#fragment",
    proxy(second),
    proxy(first),
  ]);
  vi.advanceTimersByTime(8 * 24 * 3600_000);
  request.mockResolvedValue(new Response("now readable"));
  await fetchImageBytes(first, undefined, request);
  await fetchImageBytes(second, undefined, request);
  expect(request.mock.calls.slice(-2)).toEqual([
    [first, expect.anything()],
    [second, expect.anything()],
  ]);
});

it("does not retry HTTP errors, cancellations or disabled requests", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockRejectedValue(failure);
  expect((await fetchImageBytes(first, undefined, request)).status).toBe(404);
  await expect(
    fetchImageBytes(first, AbortSignal.abort(), request),
  ).rejects.toBe(failure);
  vi.mocked(getConfig).mockReturnValue({});
  await expect(fetchImageBytes(first, undefined, request)).rejects.toBe(
    failure,
  );
  expect(request).toHaveBeenCalledTimes(3);
});
