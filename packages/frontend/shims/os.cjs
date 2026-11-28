"use strict";
module.exports = {
  EOL: "\n",
  platform: () => "linux",
  type: () => "Linux",
  arch: () => "x64",
  release: () => "6.0.0",
  hostname: () => "localhost",
  homedir: () => "/home/user",
  tmpdir: () => "/tmp",
  endianness: () => "LE",
  cpus: () => [],
  totalmem: () => 8 * 1024 ** 3,
  freemem: () => 4 * 1024 ** 3,
  loadavg: () => [0, 0, 0],
  uptime: () => 0,
  userInfo: () => ({ username: "user", uid: 1000, gid: 1000, shell: "/bin/sh", homedir: "/home/user" }),
  networkInterfaces: () => ({}),
};
