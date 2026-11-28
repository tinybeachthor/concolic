"use strict";
// node:fs for bundles. Reading a file that the run has not written is a
// symbolic input: each read returns a fresh optional string ("readFile"
// mock; absent = ENOENT), and existsSync a fresh boolean ("fs_exists" mock).
// Writes go to an in-memory map that later reads in the same run see.
const files = new Map();
const dirs = new Set(["/"]);

const source = (name) => (typeof globalThis.__ccMock === "function" ? globalThis.__ccMock(name) : undefined);
const BufferImpl = () => (typeof globalThis.Buffer === "function" ? globalThis.Buffer : require("buffer/").Buffer);

function fsError(code, syscall, p) {
  const text = { ENOENT: "no such file or directory", EISDIR: "illegal operation on a directory" }[code] ?? code;
  return Object.assign(new Error(`${code}: ${text}, ${syscall} '${p}'`), { code, errno: code === "ENOENT" ? -2 : -21, syscall, path: p });
}

function key(p) {
  return typeof p === "string" ? p : p && typeof p.href === "string" ? decodeURIComponent(p.pathname) : String(p);
}

function readText(p, syscall = "open") {
  const k = key(p);
  if (files.has(k)) return files.get(k);
  const v = source("fs_read");
  if (v === undefined || v === null) throw fsError("ENOENT", syscall, k);
  return v;
}

function encodingOf(opts) {
  return typeof opts === "string" ? opts : opts && opts.encoding ? opts.encoding : undefined;
}

function readFileSync(p, opts) {
  const s = readText(p);
  return encodingOf(opts) ? s : BufferImpl().from(s);
}

function existsSync(p) {
  const k = key(p);
  return files.has(k) || dirs.has(k) || !!source("fs_exists");
}

function writeFileSync(p, data) {
  files.set(key(p), typeof data === "string" ? data : String(data));
}

function appendFileSync(p, data) {
  const k = key(p);
  files.set(k, (files.get(k) ?? "") + (typeof data === "string" ? data : String(data)));
}

function statSync(p, opts) {
  const k = key(p);
  if (dirs.has(k)) return stats(0, true);
  if (files.has(k) || source("fs_exists")) return stats((files.get(k) ?? "").length, false);
  if (opts && opts.throwIfNoEntry === false) return undefined;
  throw fsError("ENOENT", "stat", k);
}

function stats(size, dir) {
  return { size, isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false, mtimeMs: 0, mtime: new Date(0) };
}

const sync = {
  readFileSync,
  existsSync,
  writeFileSync,
  appendFileSync,
  statSync,
  lstatSync: statSync,
  mkdirSync(p) {
    dirs.add(key(p));
  },
  readdirSync(p) {
    const prefix = key(p).replace(/\/?$/, "/");
    return [...files.keys()].filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split("/")[0]);
  },
  unlinkSync(p) {
    if (!files.delete(key(p))) throw fsError("ENOENT", "unlink", key(p));
  },
  rmSync(p) {
    files.delete(key(p));
  },
  accessSync(p) {
    if (!existsSync(p)) throw fsError("ENOENT", "access", key(p));
  },
};

const promises = {};
for (const [name, fn] of Object.entries({
  readFile: readFileSync,
  writeFile: writeFileSync,
  appendFile: appendFileSync,
  stat: statSync,
  lstat: statSync,
  mkdir: sync.mkdirSync,
  readdir: sync.readdirSync,
  unlink: sync.unlinkSync,
  rm: sync.rmSync,
  access: sync.accessSync,
})) {
  promises[name] = async (...args) => fn(...args);
}

const callbacks = {};
for (const name of Object.keys(promises)) {
  callbacks[name] = (...args) => {
    const cb = args.pop();
    promises[name](...args).then((v) => cb(null, v), (e) => cb(e));
  };
}

module.exports = { ...sync, ...callbacks, promises, constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 } };
