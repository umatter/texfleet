// What an uploaded zip's central directory is allowed to cost BEFORE adm-zip
// parses it.
//
// importZip used to call `new AdmZip(buf).getEntries()` and only then compare
// the entry count with MAX_ENTRIES — so the count it refused on had already
// been paid for. adm-zip builds a JS object per central-directory record, plus
// one string per parent directory of each name, all synchronously in the
// request handler. Measured on adm-zip 0.6.1, on this event loop:
//
//   * entry COUNT: ~45 µs and ~9 KB of heap per record. 65,535 empty entries
//     (a 6 MB upload) took 3.3 s and 560 MB; 400,000 (a 37 MB upload, under
//     the 40 MB multipart limit) took 27 s and ~3.7 GB, which is a heap OOM
//     that takes every live editor down with it.
//   * FOLDERS: for every record, adm-zip's makeTemporaryFolders rebuilds each
//     parent path from scratch (`elements.slice(0, i + 1).join('/')`), puts it
//     in a Set, and creates a temporary ZipEntry for every distinct folder no
//     record names. So a record costs about its depth times its length in
//     joined strings, and every DISTINCT folder costs what a record does. A
//     single entry 8,000 directories deep (a 16 KB name) took 2.2 s; 10,000
//     records 32 one-letter folders deep took 20 s and 3.2 GB when each
//     record's folders were its own, against 0.65 s when they were shared;
//     and 32-deep names of 4 KB filling a 40 MB upload took 62 s and 4.8 GB.
//     The record and depth ceilings bound none of that: the "about 0.6 s"
//     once claimed here for the worst archive under them was measured on
//     shared short names only.
//
// All of it is read here straight from the archive's own records, in one pass
// over the names, and an archive over any ceiling is REFUSED whole, the way an
// implausible compression ratio is: those are attack shapes, not projects.

// Every record in the central directory: files, directories, and the build
// artifacts and reserved names importZip screens out. That is why it is twice
// MAX_ENTRIES (which counts only the files kept) rather than equal to it — a
// project at the file ceiling still has its directories and its .aux files.
export const MAX_ARCHIVE_ENTRIES = 10_000;
// '/' separators in one entry name. A LaTeX project nests a handful deep.
export const MAX_ENTRY_DEPTH = 32;
// DISTINCT folders the names imply, which bounds the temporary ZipEntry objects
// adm-zip creates (one for each folder no record names; the ones records do
// name are records already). Counted exactly, by (parent, segment), so
// thousands of files in a few dozen folders count a few dozen. A LaTeX project
// has tens to hundreds.
export const MAX_ARCHIVE_FOLDERS = 5_000;
// Bytes of every entry name together. A real project's names average well under
// a hundred bytes; this allows four hundred for each of MAX_ARCHIVE_ENTRIES. It
// bounds what adm-zip decodes and splits, and the Map built below.
export const MAX_NAME_BYTES = 4 * 1024 * 1024;
// Bytes of every parent path adm-zip spells out: for each '/' at byte p of a
// name, p + 1. This is the joined-string cost of makeTemporaryFolders, which a
// shared folder pays again for every record beneath it, so the folder count
// does not bound it. 10,000 files four folders deep come to about a megabyte.
export const MAX_PREFIX_BYTES = 8 * 1024 * 1024;
// How many parent paths adm-zip spells out: one per '/' in every name, shared
// folders counted again under every record. Each is a slice, a join and a Set
// lookup; at 10,000 records 24 deep, all in shared folders and inside every
// other ceiling, they cost 0.84 s. A real project averages a handful per name,
// and this allows ten.
export const MAX_PARENT_PATHS = 100_000;

const ENDSIG = 0x06054b50;    // end of central directory, "PK\5\6"
const END64SIG = 0x07064b50;  // zip64 end-of-central-directory LOCATOR, "PK\6\7"
const ZIP64SIG = 0x06064b50;  // zip64 end-of-central-directory RECORD, "PK\6\6"
const CENSIG = 0x02014b50;    // central directory file header, "PK\1\2"
const ENDHDR = 22;
const END64HDR = 20;
const ZIP64HDR = 56;
const CENHDR = 46;

function u64(buf, at) {
  const v = buf.readUInt32LE(at + 4) * 0x100000000 + buf.readUInt32LE(at);
  return v > Number.MAX_SAFE_INTEGER ? null : v;
}

// The (entry count, central directory offset) pair adm-zip will use. This is
// adm-zip 0.6.1's readMainHeader, step for step, including its zip64 search —
// it has to be the SAME record adm-zip then reads, or an archive could show one
// directory to this check and another to the parser. The caller holds the two
// together: a count that differs from adm-zip's own getEntryCount() is refused.
// null for anything adm-zip itself refuses (no record, a truncated one).
function locate(buf) {
  let i = buf.length - ENDHDR;
  const max = Math.max(0, i - 0xffff);
  let n = max;
  let endOffset = -1;
  let endStart = buf.length;
  for (; i >= n; i--) {
    if (buf[i] !== 0x50) continue;
    const sig = buf.readUInt32LE(i);
    if (sig === ENDSIG) { endOffset = i; endStart = i + ENDHDR; n = i - END64HDR; continue; }
    if (sig === END64SIG) { n = max; continue; }
    if (sig === ZIP64SIG) {
      const size = u64(buf, i + 4);
      if (size === null) return null;
      endOffset = i;
      endStart = i + size + 12;
      break;
    }
  }
  if (endOffset === -1) return null;
  const rec = buf.subarray(endOffset, endStart);
  if (rec.length === ENDHDR && rec.readUInt32LE(0) === ENDSIG) {
    return { entries: rec.readUInt16LE(8), offset: rec.readUInt32LE(16) };
  }
  if (rec.length >= ZIP64HDR && rec.readUInt32LE(0) === ZIP64SIG) {
    const entries = u64(rec, 24);
    const offset = u64(rec, 48);
    return entries === null || offset === null ? null : { entries, offset };
  }
  return null;
}

/**
 * @param buf          the uploaded archive
 * @param parserCount  adm-zip's getEntryCount() on the SAME buffer, read before
 *                     its entries are (the constructor reads only the header)
 * @returns a refusal sentence, or null to let adm-zip read the entries
 */
export function zipDirectoryRefusal(buf, parserCount) {
  const dir = locate(buf);
  // adm-zip found no usable record either and will say so in its own words.
  if (!dir) return null;
  if (dir.entries !== parserCount) {
    return 'archive refused: its central directory could not be read consistently';
  }
  if (dir.entries > MAX_ARCHIVE_ENTRIES) {
    return `archive refused: ${dir.entries} entries in its directory (limit ${MAX_ARCHIVE_ENTRIES}, `
      + 'counting folders and skipped build files)';
  }
  // The records adm-zip is about to read, walked the way it walks them. A
  // record that does not parse ends the walk: adm-zip throws on that same
  // record, after the ones checked here.
  //
  // Folders are keyed by (parent folder id, segment bytes), so the Map holds
  // each distinct folder once and its keys come to at most the name bytes,
  // which are bounded before they are walked. Keyed on BYTES: adm-zip decodes
  // the name before it splits it, and two distinct byte segments can decode to
  // one string but one byte segment never decodes to two (a '/' byte is '/' in
  // UTF-8 and in CP437, and ends any partial sequence), so this count is an
  // upper bound on the folders adm-zip makes.
  let nameBytes = 0;
  let prefixBytes = 0;
  let parentPaths = 0;
  const folders = new Map();
  let at = dir.offset;
  for (let e = 0; e < dir.entries; e++) {
    if (at + CENHDR > buf.length || buf.readUInt32LE(at) !== CENSIG) return null;
    const nameLen = buf.readUInt16LE(at + 28);
    const name = at + CENHDR;
    if (name + nameLen > buf.length) return null;
    if ((nameBytes += nameLen) > MAX_NAME_BYTES) {
      return `archive refused: its entry names come to more than ${MAX_NAME_BYTES} bytes (limit ${MAX_NAME_BYTES})`;
    }
    let depth = 0;
    let parent = 0;
    let segment = name;
    for (let k = name; k < name + nameLen; k++) {
      if (buf[k] !== 0x2f) continue;
      if (++depth > MAX_ENTRY_DEPTH) {
        return `archive refused: an entry is nested more than ${MAX_ENTRY_DEPTH} folders deep`;
      }
      if (++parentPaths > MAX_PARENT_PATHS) {
        return `archive refused: its entries sit under more than ${MAX_PARENT_PATHS} folders in all, counting a `
          + `folder again for every entry beneath it (limit ${MAX_PARENT_PATHS})`;
      }
      if ((prefixBytes += k - name + 1) > MAX_PREFIX_BYTES) {
        return `archive refused: its folder names, spelled out for every entry beneath them, come to more than `
          + `${MAX_PREFIX_BYTES} bytes (limit ${MAX_PREFIX_BYTES})`;
      }
      const key = `${parent}/${buf.latin1Slice(segment, k)}`;
      let id = folders.get(key);
      if (id === undefined) {
        id = folders.size + 1;
        if (id > MAX_ARCHIVE_FOLDERS) {
          return `archive refused: its entries name more than ${MAX_ARCHIVE_FOLDERS} distinct folders `
            + `(limit ${MAX_ARCHIVE_FOLDERS})`;
        }
        folders.set(key, id);
      }
      parent = id;
      segment = k + 1;
    }
    at += CENHDR + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return null;
}
