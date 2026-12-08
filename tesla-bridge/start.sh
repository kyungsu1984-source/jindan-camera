#!/usr/bin/env bash
# Termux launcher: connects adb to this phone and starts the relay.
# One-time setup and the adb pairing steps are in README.md.
set -e
cd "$(dirname "$0")"
JAR="${JAR:-scrcpy-server-v5.0.1}"

command -v termux-wake-lock >/dev/null && termux-wake-lock || true

# Reuse the loopback adb connection opened with "adb tcpip 5555" (survives Wi-Fi changes until reboot).
if ! adb devices | grep -q "localhost:5555"; then
  adb connect localhost:5555 >/dev/null 2>&1 || true
fi

devices=$(adb devices | awk 'NR>1 && $2=="device" {print $1}')
if [ -z "$devices" ]; then
  echo "adb 연결된 기기가 없습니다. README.md의 '무선 디버깅 연결' 절차를 먼저 진행하세요." >&2
  exit 1
fi

args=()
if [ "$(echo "$devices" | wc -l)" -gt 1 ]; then
  if echo "$devices" | grep -qx "localhost:5555"; then
    args+=(--serial localhost:5555)
  else
    args+=(--serial "$(echo "$devices" | head -1)")
  fi
fi
if [ -f "$JAR" ]; then
  args+=(--push "$JAR")
else
  echo "참고: $JAR 파일이 없어 휴대폰에 이미 올라간 서버를 사용합니다." >&2
fi

exec node relay/relay.js "${args[@]}" "$@"
