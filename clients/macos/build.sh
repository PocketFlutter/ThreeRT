#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FFI_DIR="$(cd "$SCRIPT_DIR/../ffi" && pwd)"
FFI_LIB="$FFI_DIR/target/aarch64-apple-darwin/release/libthreert_client_ffi.a"

BUILD_FFI=0
RUN_TESTS=0

for arg in "$@"; do
  case "$arg" in
    --build-ffi) BUILD_FFI=1 ;;
    --test) RUN_TESTS=1 ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--build-ffi] [--test]" >&2
      exit 2
      ;;
  esac
done

if [[ "$BUILD_FFI" -eq 1 || ! -f "$FFI_LIB" ]]; then
  echo "==> Building threert-client-ffi (aarch64-apple-darwin)..."
  (cd "$FFI_DIR" && MACOSX_DEPLOYMENT_TARGET=14.0 cargo build --release --target aarch64-apple-darwin)
fi

echo "==> Generating ThreeRT.xcodeproj with xcodegen..."
(cd "$SCRIPT_DIR" && xcodegen generate)

echo "==> Building ThreeRT.app..."
xcodebuild build \
  -project "$SCRIPT_DIR/ThreeRT.xcodeproj" \
  -scheme ThreeRT \
  -configuration Release \
  -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath "$SCRIPT_DIR/.build" \
  CODE_SIGN_IDENTITY="-" \
  CODE_SIGNING_REQUIRED=NO \
  AD_HOC_CODE_SIGNING_ALLOWED=YES

test -x "$SCRIPT_DIR/.build/Build/Products/Release/ThreeRT.app/Contents/MacOS/ThreeRT"

if [[ "$RUN_TESTS" -eq 1 ]]; then
  echo "==> Running ThreeRTTests..."
  xcodebuild test \
    -project "$SCRIPT_DIR/ThreeRT.xcodeproj" \
    -scheme ThreeRT \
    -configuration Release \
    -destination 'platform=macOS,arch=arm64' \
    -derivedDataPath "$SCRIPT_DIR/.build" \
    CODE_SIGN_IDENTITY="-" \
    CODE_SIGNING_REQUIRED=NO \
    AD_HOC_CODE_SIGNING_ALLOWED=YES
fi
