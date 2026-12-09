import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stageAgent } from "./stage-agent.mjs";

/**
 * The personal Agent as Linux packages: the same files in a .deb and an
 * .rpm. Node and the service go to /opt/formicand-agent, the command to
 * /usr/bin/formicand-agent, and a systemd user unit starts the service when
 * a user logs in. Installing enables the unit for every user; a server that
 * should run it without anyone logged in turns on lingering for that user.
 */

export const INSTALL_ROOT = "/opt/formicand-agent";
const ARCHES = { x64: { deb: "amd64", rpm: "x86_64" }, arm64: { deb: "arm64", rpm: "aarch64" } };

/** The command on PATH: the bundled Node running the service's command line. */
export const LAUNCHER = `#!/bin/sh
exec ${INSTALL_ROOT}/node/bin/node ${INSTALL_ROOT}/app/dist/agent/cli.js "$@"
`;

/**
 * Started for each user at login (default.target), after the desktop session
 * when there is one, so a desktop's display reaches the window tools.
 */
export const SERVICE_UNIT = `[Unit]
Description=Formicand Agent (personal Agent)
Documentation=https://github.com/suntianc/formicand
After=network-online.target graphical-session.target

[Service]
Type=simple
ExecStart=/usr/bin/formicand-agent serve
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;

const ENABLE = `if command -v systemctl >/dev/null 2>&1; then
  systemctl --global enable formicand-agent.service >/dev/null 2>&1 || true
fi
cat <<'NOTE'
Formicand Agent 已安装。重新登录后它会自动启动，或现在运行：systemctl --user start formicand-agent
设置模型：formicand-agent model set
服务器上没人登录也要运行时：sudo loginctl enable-linger <用户名>
NOTE
`;
const DISABLE = `if command -v systemctl >/dev/null 2>&1; then
  systemctl --global disable formicand-agent.service >/dev/null 2>&1 || true
fi
`;

/** Debian's control file; Installed-Size is in KiB. */
export function debControl({ version, arch, installedKiB }) {
  return `Package: formicand-agent
Version: ${version.replace(/-/, "~")}
Section: utils
Priority: optional
Architecture: ${ARCHES[arch].deb}
Maintainer: Formicand contributors <noreply@users.noreply.github.com>
Installed-Size: ${String(installedKiB)}
Homepage: https://github.com/suntianc/formicand
Description: Formicand Agent, a personal Agent that runs as a background service
 It talks with its owner, works with files, the web and installed tools, and
 on a desktop session operates windows through computer-use-linux.
`;
}

/** The rpm spec over files already laid out in the build root; nothing is compiled or stripped. */
export function rpmSpec({ version, arch, files }) {
  const [base, pre] = version.split("-");
  return `%define _build_id_links none
%define debug_package %{nil}
%global __os_install_post %{nil}
%global __strip /bin/true
Name: formicand-agent
Version: ${base}
Release: ${pre ? `0.${pre.replaceAll("-", ".")}` : "1"}
Summary: Formicand Agent, a personal Agent that runs as a background service
License: MIT
URL: https://github.com/suntianc/formicand
BuildArch: ${ARCHES[arch].rpm}
AutoReqProv: no

%description
It talks with its owner, works with files, the web and installed tools, and
on a desktop session operates windows through computer-use-linux.

%install
cp -a %{_sourcedir}/root/. %{buildroot}/

%post
${ENABLE}
%preun
if [ "$1" = 0 ]; then
${DISABLE}fi

%files
${files.join("\n")}
`;
}

async function sizeOf(path) {
  const info = await stat(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(path)) total += await sizeOf(join(path, entry));
  return total;
}

/** Lays out the installed tree under `root`. */
async function layout(root, stage) {
  await mkdir(join(root, "opt/formicand-agent"), { recursive: true });
  await cp(join(stage.app, ".."), join(root, "opt/formicand-agent"), {
    recursive: true,
    verbatimSymlinks: true
  });
  await mkdir(join(root, "usr/bin"), { recursive: true });
  await writeFile(join(root, "usr/bin/formicand-agent"), LAUNCHER);
  await chmod(join(root, "usr/bin/formicand-agent"), 0o755);
  await mkdir(join(root, "usr/lib/systemd/user"), { recursive: true });
  await writeFile(join(root, "usr/lib/systemd/user/formicand-agent.service"), SERVICE_UNIT);
}

/**
 * Builds release/formicand-agent_<version>_<arch>.deb with dpkg-deb and
 * release/formicand-agent-<version>.<arch>.rpm with rpmbuild, on Linux.
 */
export async function packageAgentLinux(root = process.cwd(), arch = process.arch) {
  if (process.platform !== "linux" || !ARCHES[arch])
    throw new Error("Linux 包只能在 Linux x64 或 arm64 上打");
  const stage = await stageAgent({ output: resolve(root, `.tmp/agent-stage/linux-${arch}`), root, arch });
  const { version } = stage;
  const work = resolve(root, `.tmp/agent-linux-${arch}`);
  await rm(work, { recursive: true, force: true });
  await mkdir(resolve(root, "release"), { recursive: true });

  const deb = join(work, "deb");
  await layout(deb, stage);
  await mkdir(join(deb, "DEBIAN"));
  const installedKiB = Math.ceil((await sizeOf(join(deb, "opt"))) / 1024) + 4;
  await writeFile(join(deb, "DEBIAN/control"), debControl({ version, arch, installedKiB }));
  await writeFile(join(deb, "DEBIAN/postinst"), `#!/bin/sh\nset -e\n${ENABLE}`);
  await writeFile(join(deb, "DEBIAN/prerm"), `#!/bin/sh\nset -e\n${DISABLE}`);
  await chmod(join(deb, "DEBIAN/postinst"), 0o755);
  await chmod(join(deb, "DEBIAN/prerm"), 0o755);
  const debFile = resolve(root, `release/formicand-agent_${version}_${ARCHES[arch].deb}.deb`);
  execFileSync("dpkg-deb", ["--build", "--root-owner-group", "-Zxz", deb, debFile], { stdio: "inherit" });

  const rpm = join(work, "rpm");
  await layout(join(rpm, "SOURCES/root"), stage);
  const files = [
    `${INSTALL_ROOT}`,
    "/usr/bin/formicand-agent",
    "/usr/lib/systemd/user/formicand-agent.service"
  ];
  await mkdir(join(rpm, "SPECS"), { recursive: true });
  const spec = join(rpm, "SPECS/formicand-agent.spec");
  await writeFile(spec, rpmSpec({ version, arch, files }));
  execFileSync("rpmbuild", ["-bb", "--define", `_topdir ${rpm}`, spec], { stdio: "inherit" });
  const built = join(rpm, "RPMS", ARCHES[arch].rpm);
  const [rpmName] = await readdir(built);
  if (!rpmName) throw new Error("rpmbuild 没有产出 rpm 包");
  const rpmFile = resolve(root, `release/formicand-agent-${version}.${ARCHES[arch].rpm}.rpm`);
  await cp(join(built, rpmName), rpmFile);
  return { deb: debFile, rpm: rpmFile, version };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const built = await packageAgentLinux();
  console.log(`Linux 包：\n${built.deb}\n${built.rpm}`);
}
