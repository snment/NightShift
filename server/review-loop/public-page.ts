import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isPublicDomainAddress } from "../custom-domain.ts";

export function publicPageUrl(raw: string): URL {
  const url = new URL(raw);
  if (raw.length > 2048 || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|ts\.net)\.?$/i.test(url.hostname)) throw new Error("Page reader permits public HTTP(S) pages on standard ports only");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicDomainAddress(host)) throw new Error("Page reader refused a non-public address");
  url.hash = "";
  return url;
}

export async function publicPageAddress(url: URL, resolve = lookup): Promise<LookupAddress> {
  const addresses = await resolve(url.hostname.replace(/^\[|\]$/g, ""), { all: true, verbatim: true });
  if (!addresses.length || addresses.some((one) => !isPublicDomainAddress(one.address))) throw new Error("Page reader DNS contains a non-public address");
  return addresses.find((one) => one.family === 4) ?? addresses[0]!;
}

export function readPublicPage(url: URL, address: LookupAddress, signal: AbortSignal): Promise<{ location?: string; text: string }> {
  return new Promise((resolve, reject) => {
    const pinned: LookupFunction = (_host, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family);
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { agent: false, lookup: pinned, signal, headers: { Accept: "text/html,text/plain,application/xhtml+xml", "Accept-Encoding": "identity", "User-Agent": "NightShift-public-reader/1.0" } }, (res) => {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) { res.destroy(); resolve({ location: res.headers.location, text: "" }); return; }
      if (status !== 200 || !/^(?:text\/(?:html|plain)|application\/xhtml\+xml)(?:;|$)/i.test(res.headers["content-type"] ?? "") || (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity")) { res.destroy(); reject(new Error(`Page reader HTTP ${status} or unsupported content type/encoding`)); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1_000_000) { res.destroy(); reject(new Error("Page reader byte limit exceeded")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", () => reject(new Error("Page reader unreachable or timed out")));
    req.end();
  });
}

async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Page reader timed out"));
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function pageText(html: string): string {
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let at = 0;
  while (at < html.length) {
    const start = html.indexOf("<", at);
    if (start < 0) { parts.push(html.slice(at)); break; }
    parts.push(html.slice(at, start), " ");
    const end = html.indexOf(">", start + 1);
    if (end < 0) { parts.push(html.slice(start)); break; }
    const tag = lower.slice(start + 1, Math.min(end, start + 32)).trim().split(/[\s/>]/, 1)[0];
    if (tag === "script" || tag === "style" || tag === "noscript") {
      const close = lower.indexOf(`</${tag}`, end + 1);
      if (close < 0) break;
      const closeEnd = html.indexOf(">", close + tag.length + 2);
      if (closeEnd < 0) break;
      at = closeEnd + 1;
    } else at = end + 1;
  }
  return parts.join("").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim().slice(0, 20_000);
}

export async function openPublicPage(raw: string, signal: AbortSignal, deps: { address?: typeof publicPageAddress; read?: typeof readPublicPage } = {}): Promise<{ url: string; content: string; accessed: string }> {
  let url = publicPageUrl(raw);
  for (let redirects = 0; redirects <= 3; redirects++) {
    signal.throwIfAborted();
    const address = await abortable((deps.address ?? publicPageAddress)(url), signal);
    signal.throwIfAborted();
    const response = await (deps.read ?? readPublicPage)(url, address, signal);
    if (response.location) { url = publicPageUrl(new URL(response.location, url).href); continue; }
    const content = pageText(response.text);
    signal.throwIfAborted();
    if (content.length < 80) throw new Error("Page reader found empty or JS-only content");
    return { url: url.href, content, accessed: new Date().toISOString() };
  }
  throw new Error("Page reader redirect limit exceeded");
}
