// Where this code runs: Cloudflare's trace endpoint, fetched from inside a Worker/DO, reports the egress colo.
export async function cfTrace(): Promise<Record<string, string>> {
  const started = Date.now();
  const text = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
  const out: Record<string, string> = { traceMs: String(Date.now() - started) };
  for (const line of text.split("\n")) {
    const [key, value] = line.split("=");
    if (key && value && ["colo", "loc", "http", "tls"].includes(key)) out[key] = value;
  }
  return out;
}
