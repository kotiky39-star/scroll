#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
TOOLCHAIN="$HOME/workspace/android-toolchain"
export JAVA_HOME="$TOOLCHAIN/jdk"
export PATH="$JAVA_HOME/bin:$PATH"
BT="$TOOLCHAIN/sdk/build-tools/34.0.0"
ANDROID_JAR="$TOOLCHAIN/sdk/platforms/android-34/android.jar"
BUILD=build

# Пароль keystore: из env или signing/password.txt. В скрипте пароля нет.
if [ -n "${TUSH_KEYSTORE_PASSWORD:-}" ]; then
  KS_PASSWORD="$TUSH_KEYSTORE_PASSWORD"
elif [ -f signing/password.txt ]; then
  IFS= read -r KS_PASSWORD < signing/password.txt || true
  KS_PASSWORD="${KS_PASSWORD%$'\r'}"
else
  echo "ОШИБКА: нет пароля keystore." >&2
  echo "Задай TUSH_KEYSTORE_PASSWORD или создай signing/password.txt" >&2
  echo "(первая строка — пароль; файл не коммитить и никому не отправлять)." >&2
  exit 1
fi
if [ -z "${KS_PASSWORD:-}" ]; then
  echo "ОШИБКА: пароль keystore пустой." >&2
  exit 1
fi
export TUSH_KS_PASS="$KS_PASSWORD"

# Новый ключ НЕ генерируем: другой ключ = обновления не встанут поверх.
if [ ! -f signing/tush.keystore ]; then
  echo "ОШИБКА: signing/tush.keystore не найден." >&2
  echo "Без исходного ключа подписанный APK не обновит установленное" >&2
  echo "приложение. Восстанови keystore из резервной копии." >&2
  exit 1
fi

# Закреплённый отпечаток сертификата подписи (SHA-256, из tush.apk 1.3.1).
PINNED_CERT_SHA256="d59b2e9852af62aaa3101c7c9bdc589c3e57bcadaa884cf62db9ba2a1b871328"

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex"

echo "== resources =="
"$BT/aapt2" compile --dir android/res -o "$BUILD/compiled.zip"
"$BT/aapt2" link -I "$ANDROID_JAR" \
  --manifest android/AndroidManifest.xml \
  --java "$BUILD/gen" \
  -A assets \
  -o "$BUILD/unsigned.apk" \
  "$BUILD/compiled.zip"

echo "== java =="
find android/src "$BUILD/gen" -name '*.java' | LC_ALL=C sort > "$BUILD/sources.txt"
"$JAVA_HOME/bin/javac" -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$ANDROID_JAR" \
  -d "$BUILD/classes" @"$BUILD/sources.txt"

echo "== dex =="
mapfile -t CLASS_FILES < <(find "$BUILD/classes" -name '*.class' | LC_ALL=C sort)
"$BT/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$BUILD/dex" \
  "${CLASS_FILES[@]}"

echo "== package =="
cp "$BUILD/unsigned.apk" "$BUILD/with-dex.apk"
(cd "$BUILD/dex" && zip -q ../with-dex.apk classes.dex)
"$BT/zipalign" -f 4 "$BUILD/with-dex.apk" "$BUILD/aligned.apk"

echo "== sign =="
"$BT/apksigner" sign \
  --ks signing/tush.keystore --ks-key-alias tush \
  --ks-pass env:TUSH_KS_PASS --key-pass env:TUSH_KS_PASS \
  --out tush.apk "$BUILD/aligned.apk"
"$BT/apksigner" verify --verbose tush.apk

echo "== cert pin =="
CERT_SHA256="$("$BT/apksigner" verify --print-certs tush.apk \
  | sed -n 's/.*certificate SHA-256 digest: //p' \
  | head -n 1 | tr -d '[:space:]' | tr 'A-F' 'a-f')"
if [ "$CERT_SHA256" != "$PINNED_CERT_SHA256" ]; then
  echo "ОШИБКА: сертификат подписи не совпал с закреплённым!" >&2
  echo "  ожидался: $PINNED_CERT_SHA256" >&2
  echo "  получен:  ${CERT_SHA256:-<не удалось прочитать>}" >&2
  echo "Такой APK не встанет обновлением поверх установленного." >&2
  exit 1
fi
echo "сертификат совпал: $CERT_SHA256"

BADGING="$("$BT/aapt2" dump badging tush.apk || true)"
printf '%s\n' "$BADGING" | head -8
ls -lh tush.apk
