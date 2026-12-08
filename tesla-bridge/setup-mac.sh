#!/usr/bin/env bash
# Tesla Bridge installer for macOS (also works on Linux). No administrator rights needed.
# Run in Terminal:
#   curl -fsSL https://raw.githubusercontent.com/kyungsu1984-source/jindan-camera/main/tesla-bridge/setup-mac.sh | bash
# Installs into ~/tesla-bridge: the app, portable Node.js, Android platform-tools (adb) and
# scrcpy-server, then creates run.command (double-click to start).
set -euo pipefail

SERVER_VERSION=5.0.1
ROOT="${TB_ROOT:-$HOME/tesla-bridge}"
REPO_URL="${TB_REPO_URL:-https://codeload.github.com/kyungsu1984-source/jindan-camera/zip/refs/heads/main}"
NODE_BASE="${TB_NODE_BASE:-https://nodejs.org/dist/latest-v22.x}"
SERVER_URL="${TB_SERVER_URL:-https://github.com/Genymobile/scrcpy/releases/download/v$SERVER_VERSION/scrcpy-server-v$SERVER_VERSION}"
TOOLS="$ROOT/tools"

step() { printf '\033[36m==> %s\033[0m\n' "$1"; }
fail() { printf '\n\033[31m설치 실패: %s\033[0m\n이 메시지를 복사해서 Claude에게 보내주세요.\n' "$1" >&2; exit 1; }
fetch() { curl -fL --retry 3 -sS -o "$2" "$1" || fail "다운로드 실패: $1"; }
sha256() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | awk '{print $1}'; }

case "$(uname -s)" in
  Darwin) os=darwin; pt_os=darwin ;;
  Linux) os=linux; pt_os=linux ;;
  *) fail "지원하지 않는 운영체제: $(uname -s)" ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) fail "지원하지 않는 CPU: $(uname -m)" ;;
esac
PT_URL="${TB_PT_URL:-https://dl.google.com/android/repository/platform-tools-latest-$pt_os.zip}"
command -v unzip >/dev/null || fail "unzip 명령이 필요합니다"

mkdir -p "$TOOLS"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

step "Tesla Bridge 내려받는 중"
fetch "$REPO_URL" "$tmp/repo.zip"
unzip -q "$tmp/repo.zip" -d "$tmp/repo"
src="$(find "$tmp/repo" -mindepth 2 -maxdepth 2 -type d -name tesla-bridge | head -1)"
[ -n "$src" ] || fail "저장소에서 tesla-bridge 폴더를 찾지 못했습니다"
cp -R "$src/." "$ROOT/"

step "Node.js 내려받는 중 (설치 없이 폴더에만 둠)"
fetch "$NODE_BASE/SHASUMS256.txt" "$tmp/SHASUMS256.txt"
line="$(grep -E "node-v[0-9.]+-$os-$arch\.tar\.gz$" "$tmp/SHASUMS256.txt" | head -1)" || true
[ -n "$line" ] || fail "Node.js $os-$arch 패키지를 찾지 못했습니다"
hash="${line%% *}"
name="${line##* }"
fetch "$NODE_BASE/$name" "$tmp/$name"
[ "$(sha256 "$tmp/$name")" = "$hash" ] || fail "Node.js 파일 검증(SHA-256) 실패"
rm -rf "$TOOLS/node"
tar -xzf "$tmp/$name" -C "$tmp"
mv "$tmp/${name%.tar.gz}" "$TOOLS/node"

step "Android platform-tools (adb) 내려받는 중"
[ -x "$TOOLS/platform-tools/adb" ] && "$TOOLS/platform-tools/adb" kill-server >/dev/null 2>&1 || true
rm -rf "$TOOLS/platform-tools"
fetch "$PT_URL" "$tmp/pt.zip"
unzip -q "$tmp/pt.zip" -d "$TOOLS"
[ -x "$TOOLS/platform-tools/adb" ] || fail "adb를 찾지 못했습니다"

step "scrcpy-server v$SERVER_VERSION 내려받는 중"
server="$ROOT/scrcpy-server-v$SERVER_VERSION"
fetch "$SERVER_URL" "$server"
[ "$(head -c 2 "$server")" = "PK" ] || fail "scrcpy-server 파일이 올바르지 않습니다: $SERVER_URL"

step "실행 파일(run.command) 만드는 중"
cat > "$ROOT/run.command" <<'RUN'
#!/usr/bin/env bash
cd "$(dirname "$0")"
export PATH="$PWD/tools/node/bin:$PWD/tools/platform-tools:$PATH"
adb start-server >/dev/null 2>&1
adb devices
if ! adb devices | awk 'NR>1 && $2=="device" {found=1} END {exit !found}'; then
  echo
  echo "[!] 승인된 휴대폰이 없습니다. USB 디버깅을 켜고 케이블을 꽂은 뒤 휴대폰에서 '허용'을 누르세요."
  read -r -p "Enter를 누르면 닫힙니다" _
  exit 1
fi
( sleep 3; open "http://localhost:8080/?mode=mse" 2>/dev/null || xdg-open "http://localhost:8080/?mode=mse" >/dev/null 2>&1 ) &
exec node relay/relay.js --push scrcpy-server-v5.0.1 "$@"
RUN
chmod +x "$ROOT/run.command" "$ROOT/start.sh" 2>/dev/null || true

step "설치 확인"
"$TOOLS/node/bin/node" --version
"$TOOLS/platform-tools/adb" version | head -1

printf '\n\033[32m설치 완료: %s\033[0m\n' "$ROOT"
echo "다음: 휴대폰을 USB로 연결(USB 디버깅 켬)한 뒤 $ROOT/run.command 를 더블클릭하세요."
