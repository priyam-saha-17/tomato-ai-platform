/** Parse a server-sent-events body into the JSON of each `data:` line. Ends at [DONE] or end of stream. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body as any as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      if (data) yield JSON.parse(data);
    }
  }
  const last = buffer.trim();
  if (last.startsWith("data:") && !last.endsWith("[DONE]")) yield JSON.parse(last.slice(5));
}

export const sseLine = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

/** Wait for the next chunk, but never forever. `onTimeout` cancels the upstream request. */
export function nextWithin(it: AsyncIterator<any>, ms: number, onTimeout: () => Error): Promise<IteratorResult<any>> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); });
  const next = it.next();
  next.catch(() => {}); // if the timeout wins, the late rejection is already handled
  return Promise.race([next, timeout]).finally(() => clearTimeout(timer));
}
