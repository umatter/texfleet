// Bounded collection of a child process's output.
//
// Every child this server spawns accumulated its output with `out += d` in a
// stream listener, unbounded, in the one process that also holds every live
// Y.Doc. Two things were measured here, and they do not say the same thing —
// the second is the reason this module exists, and the first is why it is
// written the way it is.
//
// 1. An exception thrown in a stream 'data' listener does NOT reject the
//    surrounding Promise. It is uncaught and kills the process — verified
//    directly on this build, where the listener threw and the Promise never
//    settled. V8's maximum string length here is 536,870,888 characters, so
//    `out += d` past it is that kind of exception.
//
//    But it is NOT reachable inside one compile, and the claim that it was did
//    not survive checking: a `\loop\message{…}\repeat` document produces about
//    0.25 MB/s of stdout, so reaching the string limit would take ~2,100
//    seconds against a 90-second compile timeout — 23x more time than a compile
//    is given. Treat the guard as defence in depth for a longer-lived child,
//    not as a fix for a live crash.
//
// 2. What that document DOES do, measured, is ~22 MB of stdout and a ~22 MB
//    `.log` in a 90-second compile — and the log is then read with
//    `readFileSync(path, 'utf8')`, so a JS string of twice that in UTF-16, per
//    compile, with no global limit on how many compiles run at once. That is
//    ordinary memory exhaustion rather than a single-document kill, and it is
//    worth bounding on its own: the same document now fails in about three
//    seconds with a legible reason instead of burning ninety and tens of
//    megabytes of heap.
//
// So: collect Buffers, count bytes, and stop. What is KEPT is the head — a
// toolchain says what went wrong at the top and then repeats itself — plus a
// small tail, because latexmk's own summary is the last thing it prints.

const DEFAULT_TAIL = 16 * 1024;

/**
 * Attach bounded stdout/stderr collection to a child process.
 *
 * Returns a handle whose `finish()` gives `{ text, bytes, truncated }`. The
 * child is killed as soon as the cap is passed rather than read to completion:
 * a runaway build has already told us everything it is going to.
 */
export function collectCapped(child, { limit, tailBytes = DEFAULT_TAIL, onOverflow, streams = 'both' } = {}) {
  const head = [];
  let headBytes = 0;
  const tail = [];
  let tailLen = 0;
  let bytes = 0;
  let truncated = false;

  const take = (d) => {
    const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
    bytes += buf.length;
    if (headBytes < limit) {
      const room = limit - headBytes;
      head.push(buf.length <= room ? buf : buf.subarray(0, room));
      headBytes += Math.min(buf.length, room);
    }
    if (tailBytes > 0) {
      tail.push(buf);
      tailLen += buf.length;
      while (tailLen - tail[0].length >= tailBytes) tailLen -= tail.shift().length;
    }
    if (bytes > limit && !truncated) {
      truncated = true;
      try { onOverflow?.(bytes); } catch { /* the caller's notice must not break collection */ }
      // Stop the child rather than keep reading. It cannot say anything more
      // useful, and every further byte is heap in the process serving everyone.
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  };

  // Wrapped, and this is the point of the module: an exception in a stream
  // listener is uncaught and fatal to the process. Nothing in here may throw.
  const guard = (fn) => (d) => { try { fn(d); } catch { /* never take the process down over output */ } };
  // `streams` exists because the git bridge needs stdout and stderr collected
  // SEPARATELY — one is a file's bytes, the other a diagnostic — with different
  // ceilings, so it attaches two collectors to the one child.
  if (streams !== 'stderr') child.stdout?.on('data', guard(take));
  if (streams !== 'stdout') child.stderr?.on('data', guard(take));

  return {
    get truncated() { return truncated; },
    get bytes() { return bytes; },
    // Decoded ONCE, at the end, over the concatenated bytes — decoding each
    // chunk would split a multi-byte sequence at a chunk boundary and produce
    // U+FFFD in the middle of a path.
    finish() {
      const parts = head.slice();
      if (truncated && tailBytes > 0) {
        parts.push(Buffer.from(`\n[TexFleet: output truncated at ${limit} bytes; ${bytes} produced. The end of it follows.]\n`));
        parts.push(...tail);
      }
      return { text: Buffer.concat(parts).toString('utf8'), bytes, truncated };
    },
    // Same collection, as raw bytes, for callers reading a FILE out of a child
    // (`git show <sha>:<path>`) rather than a diagnostic stream.
    finishRaw() {
      return { raw: Buffer.concat(head), bytes, truncated };
    },
  };
}
