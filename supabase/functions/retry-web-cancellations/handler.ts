interface RetryPorts {
  consume(token: string): Promise<boolean>;
  drain(): Promise<boolean>;
}

// The database schedules a single fixed task. The caller cannot supply a customer,
// subscription, billing environment, or action. Only committed queue entries count.
export async function handleRetry(req: Request, ports: RetryPorts): Promise<Response> {
  const reply = (status: number) => new Response(null, { status });
  if (req.method !== "POST") return reply(405);
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get("authorization") ?? "");
  if (!match) return reply(401);
  try {
    if (!await ports.consume(match[1]!)) return reply(401);
    return reply(await ports.drain() ? 204 : 503);
  } catch {
    return reply(503);
  }
}
