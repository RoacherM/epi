#!/bin/sh
set -eu

# Placeholders below are filled in by scripts/release.mjs when it renders this file as a release
# asset -- the repo copy is a template, never a real version/hash. Running the repo copy unrendered
# fails the SHA-256 format check further down with a clear message.
PACO_VERSION="__PACO_VERSION__"
DEFAULT_DOWNLOAD_URL="https://github.com/RoacherM/paco/releases/download/v${PACO_VERSION}/paco-${PACO_VERSION}-bundle.tar.gz"
DEFAULT_PACKAGE_SHA256="__PACO_PACKAGE_SHA256__"

# Pinned Bun runtime downloaded privately into <install-dir>/runtime/bun only when no usable Bun
# (>= MIN_BUN_VERSION) is already installed on the machine. Checksums come from oven-sh/bun's
# official SHASUMS256.txt.
BUN_VERSION="1.4.5"
MIN_BUN_VERSION="1.2.0"
DEFAULT_BUN_BASE_URL="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"

die() {
  printf 'paco installer: %s\n' "$*" >&2
  exit 1
}

show_usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  -d, --dir <path>    Directory to install the `paco` launcher (default: ~/.local/bin)
  -h, --help          Show this help message

Environment:
  PACO_BIN_DIR         Same as --dir
  PACO_INSTALL_DIR     Base directory for Paco releases and private Bun runtime (default: ~/.paco)
  PACO_BUN             Explicit path to a `bun` executable (skips detection/download)
EOF
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$1")
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$1")
  else
    die "sha256sum or shasum is required"
  fi
  printf '%s\n' "${actual%% *}"
}

verify_sha256() {
  file_path=$1
  expected=$2
  label=$3
  actual=$(sha256_file "$file_path")
  [ "$actual" = "$expected" ] || \
    die "${label} checksum mismatch (expected ${expected}, got ${actual})"
}

version_ge() {
  cur=$1
  req=$2
  # Strip optional leading 'v' or prerelease/build suffixes (e.g. 1.4.5-canary).
  cur=${cur#v}
  cur=${cur%%-*}
  cur=${cur%%+*}
  req=${req#v}

  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086
  set -- $cur
  c1=${1:-0}; c2=${2:-0}; c3=${3:-0}
  # shellcheck disable=SC2086
  set -- $req
  r1=${1:-0}; r2=${2:-0}; r3=${3:-0}
  IFS=$old_ifs

  case "$c1$c2$c3" in
    *[!0-9]* | '') return 1 ;;
  esac

  if [ "$c1" -gt "$r1" ]; then return 0; fi
  if [ "$c1" -lt "$r1" ]; then return 1; fi
  if [ "$c2" -gt "$r2" ]; then return 0; fi
  if [ "$c2" -lt "$r2" ]; then return 1; fi
  [ "$c3" -ge "$r3" ]
}

bun_meets_version() {
  candidate=$1
  min_ver=$2
  [ -x "$candidate" ] || return 1
  found=$("$candidate" --version 2>/dev/null | head -n 1 | tr -d '\r') || return 1
  version_ge "$found" "$min_ver"
}

detect_bun_target() {
  os_raw=$(uname -s)
  arch_raw=$(uname -m)

  case "$os_raw" in
    Darwin) os="darwin" ;;
    Linux) os="linux" ;;
    *) die "unsupported operating system: $os_raw (macOS and Linux are supported)" ;;
  esac

  case "$arch_raw" in
    arm64|aarch64) arch="aarch64" ;;
    x86_64|amd64) arch="x64" ;;
    *) die "unsupported architecture: $arch_raw (arm64 and x86_64 are supported)" ;;
  esac

  # Use native arm64 Bun when running inside a Rosetta x86_64 shell on Apple Silicon.
  if [ "$os" = "darwin" ] && [ "$arch" = "x64" ]; then
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf 0)" = "1" ]; then
      arch="aarch64"
    fi
  fi

  suffix=""
  if [ "$os" = "linux" ]; then
    if [ -f /lib/libc.musl-x86_64.so.1 ] || [ -f /lib/libc.musl-aarch64.so.1 ] || \
       (command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl); then
      suffix="-musl"
    fi
  fi

  if [ "$arch" = "x64" ]; then
    has_avx2=0
    if [ "$os" = "darwin" ]; then
      [ "$(sysctl -n hw.optional.avx2_0 2>/dev/null || printf 0)" = "1" ] && has_avx2=1
    elif [ -r /proc/cpuinfo ] && grep -qw avx2 /proc/cpuinfo 2>/dev/null; then
      has_avx2=1
    fi
    if [ "$has_avx2" -eq 0 ]; then
      suffix="${suffix}-baseline"
    fi
  fi

  printf '%s-%s%s\n' "$os" "$arch" "$suffix"
}

bun_sha256_for_target() {
  case "$1" in
    darwin-aarch64)          printf '%s\n' "b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10" ;;
    darwin-x64)              printf '%s\n' "a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd" ;;
    darwin-x64-baseline)     printf '%s\n' "fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891" ;;
    linux-aarch64)           printf '%s\n' "18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84" ;;
    linux-aarch64-musl)      printf '%s\n' "d655765d3a0c0fdf707e27c7aa1a4f2c84f1bbc1f759db7e6e3d3c5be414396c" ;;
    linux-x64)               printf '%s\n' "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb" ;;
    linux-x64-baseline)      printf '%s\n' "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463" ;;
    linux-x64-musl)          printf '%s\n' "9b6bdba1fa0914b6adfe48e4438212e2c106d9199b77ba642a9b8a3968a49a59" ;;
    linux-x64-musl-baseline) printf '%s\n' "96fb94108eed872ff623ed39007d6b5699a83a5d0086fcfba84921c18145e3e6" ;;
    *) die "no pinned Bun checksum for platform: $1" ;;
  esac
}

extract_zip_file() {
  zip_path=$1
  dest_dir=$2
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$zip_path" -d "$dest_dir"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$zip_path" "$dest_dir"
  else
    die "unzip or python3 is required to extract the Bun runtime"
  fi
}

ensure_bun() {
  install_dir=$1
  tmp_dir=$2
  private_bun="$install_dir/runtime/bun/bin/bun"

  explicit_bun=${PACO_BUN:-${PACO_LAUNCHER_BUN:-}}
  if [ -n "${PACO_BUN:-}" ]; then
    [ -x "$PACO_BUN" ] || die "PACO_BUN is not executable: $PACO_BUN"
    bun_meets_version "$PACO_BUN" "$MIN_BUN_VERSION" || \
      die "PACO_BUN must be Bun >=$MIN_BUN_VERSION (got $($PACO_BUN --version 2>/dev/null || printf unknown))"
    printf '%s\n' "$PACO_BUN"
    return 0
  fi

  if [ -n "$explicit_bun" ] && [ "$explicit_bun" != "$private_bun" ] && bun_meets_version "$explicit_bun" "$MIN_BUN_VERSION"; then
    printf '%s\n' "$explicit_bun"
    return 0
  fi

  if command -v bun >/dev/null 2>&1; then
    sys_bun=$(command -v bun)
    # Epi's private Bun goes away with Epi's directory, even when it is on PATH (see legacy_epi_install).
    if [ "${sys_bun#"$legacy_epi_install"/}" = "$sys_bun" ] && bun_meets_version "$sys_bun" "$MIN_BUN_VERSION"; then
      printf '%s\n' "$sys_bun"
      return 0
    fi
  fi

  if bun_meets_version "$HOME/.bun/bin/bun" "$MIN_BUN_VERSION"; then
    printf '%s\n' "$HOME/.bun/bin/bun"
    return 0
  fi

  if bun_meets_version "$private_bun" "$BUN_VERSION"; then
    printf '%s\n' "$private_bun"
    return 0
  fi

  target=$(detect_bun_target)
  bun_asset="bun-${target}.zip"
  bun_base_url=${PACO_BUN_BASE_URL:-$DEFAULT_BUN_BASE_URL}
  bun_url="${bun_base_url%/}/${bun_asset}"
  bun_expected_sha256=${PACO_BUN_SHA256:-$(bun_sha256_for_target "$target")}

  case "$bun_expected_sha256" in
    *[!0-9a-f]* | '') die "invalid Bun SHA-256: $bun_expected_sha256" ;;
  esac
  [ "${#bun_expected_sha256}" -eq 64 ] || die "invalid Bun SHA-256 length"

  printf 'Downloading Bun %s runtime (%s)...\n' "$BUN_VERSION" "$target" >&2
  bun_zip="$tmp_dir/${bun_asset}"
  curl --proto '=https,file' --tlsv1.2 --fail --location --silent --show-error \
    "$bun_url" --output "$bun_zip"
  verify_sha256 "$bun_zip" "$bun_expected_sha256" "Bun runtime"

  bun_extract="$tmp_dir/bun-extract"
  mkdir -p "$bun_extract"
  extract_zip_file "$bun_zip" "$bun_extract"

  extracted_bun="$bun_extract/bun-${target}/bun"
  [ -f "$extracted_bun" ] || die "extracted Bun archive did not contain bun-${target}/bun"

  mkdir -p "$install_dir/runtime/bun/bin"
  bun_tmp="$install_dir/runtime/bun/bin/.bun.tmp.$$"
  cp "$extracted_bun" "$bun_tmp"
  chmod 755 "$bun_tmp"
  mv -f "$bun_tmp" "$private_bun"
  printf '%s\n' "$private_bun"
}

custom_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -d|--dir)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "missing path for $1"
      custom_dir=$2
      shift 2
      ;;
    -h|--help)
      show_usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

require_command curl
require_command tar

download_url=${PACO_DOWNLOAD_URL:-$DEFAULT_DOWNLOAD_URL}
expected_sha256=${PACO_PACKAGE_SHA256:-$DEFAULT_PACKAGE_SHA256}

case "$expected_sha256" in
  *[!0-9a-f]* | '') die "invalid package SHA-256: $expected_sha256" ;;
esac
[ "${#expected_sha256}" -eq 64 ] || die "invalid package SHA-256 length"

# Paco was called Epi up to 0.2.10 (decision NM4). That version's `epi update` runs this script
# with Epi's own names for the launcher it replaces: the paco launcher goes next to the epi one and
# reuses its Bun, unless that Bun is Epi's private copy, which goes away with Epi's directory.
# Epi's release root (EPI_INSTALL_DIR) is never reused: its `current` link must keep pointing at
# Epi so the epi command works until the user removes it.
legacy_epi_home=${EPI_HOME:-$HOME/.epi}
legacy_epi_install=${EPI_INSTALL_DIR:-$legacy_epi_home}
if [ -z "${PACO_BUN:-}${PACO_LAUNCHER_BUN:-}" ] && [ -n "${EPI_BUN:-}" ]; then
  case "$EPI_BUN" in
    "$legacy_epi_install"/*) ;;
    *) PACO_LAUNCHER_BUN=$EPI_BUN ;;
  esac
fi

bin_dir=${custom_dir:-${PACO_BIN_DIR:-${PACO_LAUNCHER_BIN_DIR:-${EPI_BIN_DIR:-$HOME/.local/bin}}}}
install_dir=${PACO_INSTALL_DIR:-${PACO_LAUNCHER_INSTALL_DIR:-${PACO_HOME:-$HOME/.paco}}}
# Where paco itself reads its data: PACO_HOME, else ~/.paco (src/paths.ts), whatever install_dir is.
paco_home=${PACO_HOME:-$HOME/.paco}
# Decided before paco first runs below, so the reminder never depends on what that run creates.
epi_migration_needed=false
if [ -d "$legacy_epi_home" ] && [ ! -e "$paco_home/state" ]; then
  epi_migration_needed=true
fi

case "$bin_dir" in
  /*) ;;
  *) die "install bin directory must be an absolute path: $bin_dir" ;;
esac
case "$install_dir" in
  /*) ;;
  *) die "PACO_INSTALL_DIR must be an absolute path: $install_dir" ;;
esac

umask 077
tmp_root=${TMPDIR:-/tmp}
tmp_dir=$(mktemp -d "${tmp_root%/}/paco-install.XXXXXX") || die "could not create a temporary directory"
stage_dir=""
target_release=""
old_release_backup=""
cleanup() {
  rm -rf "$tmp_dir"
  if [ -n "$stage_dir" ]; then
    rm -rf "$stage_dir"
  fi
  if [ -n "$old_release_backup" ]; then
    if [ -n "$target_release" ] && [ ! -e "$target_release" ] && [ -e "$old_release_backup" ]; then
      mv "$old_release_backup" "$target_release" 2>/dev/null || true
    else
      rm -rf "$old_release_backup"
    fi
  fi
}
trap cleanup 0 HUP INT TERM

bun_bin=$(ensure_bun "$install_dir" "$tmp_dir")
"$bun_bin" --version >/dev/null 2>&1 || die "Bun runtime at $bun_bin failed to execute"

archive="$tmp_dir/paco-${PACO_VERSION}-bundle.tar.gz"
printf 'Downloading Paco %s...\n' "$PACO_VERSION"
curl --proto '=https,file' --tlsv1.2 --fail --location --silent --show-error \
  "$download_url" --output "$archive"
verify_sha256 "$archive" "$expected_sha256" "package"

printf 'Installing Paco %s...\n' "$PACO_VERSION"
releases_dir="$install_dir/releases"
mkdir -p "$releases_dir"
stage_dir="$releases_dir/.tmp-${PACO_VERSION}-$$"
rm -rf "$stage_dir"
mkdir -p "$stage_dir"
tar -xzf "$archive" --strip-components=1 -C "$stage_dir"
[ -f "$stage_dir/dist/cli.js" ] || die "archive is missing dist/cli.js"

# Record the previously active release so we keep N-1 on disk during upgrades (concurrently open
# `paco` TUI sessions keep their files intact until closed).
prev_version=""
if [ -L "$install_dir/current" ]; then
  prev_target=$(readlink "$install_dir/current" 2>/dev/null || true)
  case "$prev_target" in
    releases/*) prev_version=${prev_target#releases/} ;;
  esac
fi

target_release="$releases_dir/${PACO_VERSION}"
if [ -e "$target_release" ]; then
  old_release_backup="$releases_dir/.old-${PACO_VERSION}-$$"
  rm -rf "$old_release_backup"
  mv "$target_release" "$old_release_backup"
fi
mv "$stage_dir" "$target_release"
stage_dir=""
ln -sfn "releases/${PACO_VERSION}" "$install_dir/current"
if [ -n "$old_release_backup" ]; then
  rm -rf "$old_release_backup"
  old_release_backup=""
fi

for entry in "$releases_dir"/*; do
  [ -e "$entry" ] || continue
  base=$(basename "$entry")
  if [ "$base" != "$PACO_VERSION" ] && [ "$base" != "$prev_version" ]; then
    rm -rf "$entry"
  fi
done

mkdir -p "$bin_dir"
clean_bin_dir=${bin_dir%/}
paco_bin="${clean_bin_dir}/paco"
launcher_tmp="${clean_bin_dir}/.paco.tmp.$$"
quoted_bin_dir=$(sh_quote "$clean_bin_dir")
quoted_install_dir=$(sh_quote "$install_dir")
quoted_bun_bin=$(sh_quote "$bun_bin")
cat > "$launcher_tmp" <<EOF
#!/bin/sh
set -eu
BIN_DIR=${quoted_bin_dir}
INSTALL_DIR=${quoted_install_dir}
DETECTED_BUN=${quoted_bun_bin}
if [ -n "\${PACO_BUN:-}" ] && [ -x "\$PACO_BUN" ]; then
  BUN_BIN="\$PACO_BUN"
elif [ -x "\$DETECTED_BUN" ]; then
  BUN_BIN="\$DETECTED_BUN"
elif [ -x "\$INSTALL_DIR/runtime/bun/bin/bun" ]; then
  BUN_BIN="\$INSTALL_DIR/runtime/bun/bin/bun"
elif command -v bun >/dev/null 2>&1; then
  BUN_BIN=\$(command -v bun)
elif [ -x "\$HOME/.bun/bin/bun" ]; then
  BUN_BIN="\$HOME/.bun/bin/bun"
else
  printf 'paco: Bun runtime not found. Re-run the Paco installer to restore it.\n' >&2
  exit 1
fi
export PACO_LAUNCHER_BIN_DIR="\$BIN_DIR"
export PACO_LAUNCHER_INSTALL_DIR="\$INSTALL_DIR"
export PACO_LAUNCHER_BUN="\$BUN_BIN"
exec "\$BUN_BIN" "\$INSTALL_DIR/current/dist/cli.js" "\$@"
EOF
chmod 755 "$launcher_tmp"
mv -f "$launcher_tmp" "$paco_bin"

[ -x "$paco_bin" ] || die "installation finished but $paco_bin is not executable"

printf 'Installed Paco at %s (runtime: %s)\n' "$paco_bin" "$bun_bin"
"$paco_bin" --version

case ":${PATH:-}:" in
  *":${clean_bin_dir}:"*) ;;
  *)
    printf '\nAdd %s to your PATH to run paco directly:\n' "${clean_bin_dir}"
    printf "  export PATH=\"%s:\$PATH\"\n" "${clean_bin_dir}"
    ;;
esac

resolved_paco=$(command -v paco 2>/dev/null || true)
if [ -n "$resolved_paco" ] && [ "$resolved_paco" != "$paco_bin" ]; then
  printf '\nNote: another paco was found earlier in PATH at %s.\n' "$resolved_paco"
  printf 'If it is from an older npm install, remove it with "npm uninstall -g paco" or place %s earlier in PATH.\n' "${clean_bin_dir}"
fi

# Paco never reads Epi's data; say how to carry it over instead of moving a user's logins and
# sessions behind their back. Nothing is deleted or overwritten: the destination does not exist yet.
if [ "$epi_migration_needed" = true ]; then
  epi_q=$(sh_quote "$legacy_epi_home")
  paco_q=$(sh_quote "$paco_home")
  printf '\nFound Epi data at %s. Paco does not read it. To keep your logins, sessions and Manifest, before you run paco:\n' "$legacy_epi_home"
  printf '  mkdir -p %s\n' "$paco_q"
  printf '  mv -n %s/pi %s/state\n' "$epi_q" "$paco_q"
  printf '  mv -n %s/epi.json %s/paco.json\n' "$epi_q" "$paco_q"
  printf 'Then move whatever else you keep in %s into %s (skills, agents, mcp.json, hooks.json, web.json, web-auth.json, files your Manifest names by relative path, runtime/dispatch/sessions),\n' "$legacy_epi_home" "$paco_home"
  printf 'rename "epi:*" built-ins to "paco:*" in your Manifests, and each project'"'"'s .epi/epi.json to .paco/paco.json.\n'
  printf 'mv -n never overwrites: anything it skips stays in %s. Before removing it, check that only releases, current and runtime are left.\n' "$legacy_epi_home"
  printf 'The old epi command keeps working until you remove it. Details: docs/guide/install.md in the Paco repository.\n'
fi
