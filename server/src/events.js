// Machine-readable events, one JSON object per line on stdout.
//
// The server had none. Fastify is configured with a pino logger at level
// `warn`, so there IS a structured writer — but nothing in this application
// ever logged through it, and measured on a running server a 404 and a failed
// login produced zero JSON lines and, between them, no log line at all. A
// failed login left no trace anywhere: `noteFailure` is an in-memory Map and
// the audit table records registrations and admin actions, not attempts. On a
// network-reachable instance that means you cannot tell you are being attacked.
//
// Deliberately NOT pino, and deliberately not routed through app.log: raising
// Fastify's level to reach `info` would also switch on its per-request logging,
// which is a different decision with a different volume, and this module is
// used from places that never see the app object. One line, one object, stdout
// — which is what every collector reads.
//
// What belongs here is a security- or operations-relevant DECISION: a refusal,
// a lockout, a limit being hit. Not a trace. The audit log remains the record
// of what people and agents DID inside a project; this is the record of what
// the server refused at its edges, which is exactly the half the audit log
// cannot hold because the request never got that far.
const ENABLED = process.env.TEXFLEET_EVENT_LOG !== '0';

export function event(name, fields = {}) {
  if (!ENABLED) return;
  try {
    // Written directly rather than through console.log: this is the one output
    // that must stay one-object-per-line for a parser, and console formatting
    // is free to wrap or inspect.
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event: name, ...fields })}\n`);
  } catch { /* a log that throws must not take a request down */ }
}
