#!/bin/sh
# Installs Formicand without a window, for a machine that Queen and your other
# computers work in, for the current user of a Linux server or a Mac and
# without root:
#
#   curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.sh | sh
#
# It downloads the newest release's package for this machine, checks it
# against the SHA-256 published beside it, unpacks it under
# ~/.local/share/formicand-server and hands over to `formicand setup`, which
# adds the command and the login service and, the first time, asks for a
# pairing code from Queen. Running it again installs the newest version over
# the old one; the service then updates itself.
#
# FORMICAND_VERSION=<version> installs that version instead.
#
# From `main` on it is the same as agent-install.sh.
set -eu

product=formicand-server
label=Formicand
command=formicand
entry=dist/src/cli/server.js
installing=FORMICAND_INSTALLING
version=${FORMICAND_VERSION:-}
windows="irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.ps1 | iex"

# Everything runs from main, called on the last line, so a download cut short runs nothing.
main() {
  repository=suntianc/formicand

  fail() {
    echo "$command: $*" >&2
    exit 1
  }

  case "$(uname -s)" in
    Linux) system=linux ;;
    Darwin) system=mac ;;
    *) fail "这个安装命令用于 Linux 和 Mac；Windows 请在 PowerShell 里运行 $windows" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "不支持这种处理器：$(uname -m)" ;;
  esac
  [ "$system-$arch" != mac-x64 ] || fail "Mac 只支持 Apple 芯片"

  if command -v curl >/dev/null 2>&1; then
    fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
  elif command -v wget >/dev/null 2>&1; then
    fetch() { wget -q -O "$2" "$1"; }
  else
    fail "需要 curl 或 wget"
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    digest() { sha256sum "$1" | cut -d ' ' -f 1; }
  elif command -v shasum >/dev/null 2>&1; then
    digest() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
  else
    fail "需要 sha256sum 或 shasum 来核对下载的文件"
  fi
  command -v tar >/dev/null 2>&1 || fail "需要 tar"

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT INT TERM

  if [ -z "$version" ]; then
    # The newest release that has a package for this machine; prereleases count, as for the desktop App.
    fetch "https://api.github.com/repos/$repository/releases?per_page=20" "$work/releases.json" ||
      fail "连不上 GitHub，稍后再试"
    version=$(grep -o "\"browser_download_url\": *\"[^\"]*/$product-[0-9][^\"/]*-$system-$arch\\.tar\\.gz\"" "$work/releases.json" |
      head -n 1 | sed "s|.*/$product-\\(.*\\)-$system-$arch\\.tar\\.gz\"|\\1|")
    [ -n "$version" ] || fail "发布页上还没有 $system $arch 的 $label"
  fi
  case "$version" in
    *[!0-9A-Za-z.-]* | "") fail "版本号不对：$version" ;;
  esac

  name="$product-$version-$system-$arch.tar.gz"
  base="https://github.com/$repository/releases/download/v$version"
  echo "正在下载 $label ${version}（$system ${arch}）…"
  fetch "$base/$name" "$work/$name" || fail "下载失败：$base/$name"
  fetch "$base/$name.sha256" "$work/$name.sha256" || fail "下载失败：$base/$name.sha256"
  expected=$(cut -d ' ' -f 1 <"$work/$name.sha256")
  [ "$(digest "$work/$name")" = "$expected" ] || fail "下载的文件和发布页的 SHA-256 不一致，已停止安装"

  root=${XDG_DATA_HOME:-$HOME/.local/share}/$product
  mkdir -p "$root/versions"
  partial="$root/versions/.$version.partial"
  rm -rf "$partial"
  mkdir -p "$partial"
  tar -xzf "$work/$name" -C "$partial"
  if ! "$partial/node/bin/node" --version >/dev/null 2>&1; then
    rm -rf "$partial"
    fail "这个系统运行不了包里的 Node；Linux 需要 glibc 2.28 以上，Alpine 不行"
  fi
  rm -rf "${root:?}/versions/$version"
  mv "$partial" "$root/versions/$version"

  # This script may itself be arriving on standard input, so setup asks its questions on the terminal.
  input=/dev/null
  if (: </dev/tty) 2>/dev/null; then input=/dev/tty; fi
  env "$installing=1" "$root/versions/$version/node/bin/node" "$root/versions/$version/app/$entry" setup <"$input"
}

main "$@"
