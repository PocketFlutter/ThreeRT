#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FFI_DIR="$(cd "$SCRIPT_DIR/../ffi" && pwd)"
FFI_SIM_LIB="$FFI_DIR/target/aarch64-apple-ios-sim/release/libthreert_client_ffi.a"
FFI_DEV_LIB="$FFI_DIR/target/aarch64-apple-ios/release/libthreert_client_ffi.a"

BUILD_FFI=0
RUN_TESTS=0
BUILD_DEVICE=0

for arg in "$@"; do
  case "$arg" in
    --build-ffi) BUILD_FFI=1 ;;
    --test) RUN_TESTS=1 ;;
    --device) BUILD_DEVICE=1 ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--build-ffi] [--test] [--device]" >&2
      exit 2
      ;;
  esac
done

export IPHONEOS_DEPLOYMENT_TARGET=17.0

if [[ "$BUILD_DEVICE" -eq 1 ]]; then
  if [[ "$BUILD_FFI" -eq 1 || ! -f "$FFI_DEV_LIB" ]]; then
    echo "==> Building threert-client-ffi (aarch64-apple-ios)..."
    export BINDGEN_EXTRA_CLANG_ARGS_aarch64_apple_ios="-isysroot $(xcrun --sdk iphoneos --show-sdk-path)"
    (cd "$FFI_DIR" && cargo build --release --target aarch64-apple-ios)
  fi
else
  if [[ "$BUILD_FFI" -eq 1 || ! -f "$FFI_SIM_LIB" ]]; then
    echo "==> Building threert-client-ffi (aarch64-apple-ios-sim)..."
    export BINDGEN_EXTRA_CLANG_ARGS_aarch64_apple_ios_sim="-isysroot $(xcrun --sdk iphonesimulator --show-sdk-path)"
    (cd "$FFI_DIR" && cargo build --release --target aarch64-apple-ios-sim)
  fi
fi

echo "==> Generating ThreeRT-iOS.xcodeproj with xcodegen..."
(cd "$SCRIPT_DIR" && xcodegen generate)

if [[ "$BUILD_DEVICE" -eq 1 ]]; then
  echo "==> Building ThreeRT-iOS.app (iOS device)..."
  xcodebuild build \
    -project "$SCRIPT_DIR/ThreeRT-iOS.xcodeproj" \
    -scheme ThreeRT-iOS \
    -configuration Release \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$SCRIPT_DIR/.build" \
    CODE_SIGN_IDENTITY="" \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGNING_ALLOWED=NO

  test -x "$SCRIPT_DIR/.build/Build/Products/Release-iphoneos/ThreeRT-iOS.app/ThreeRT-iOS"
  exit 0
fi

echo "==> Building ThreeRT-iOS.app (iOS Simulator)..."
xcodebuild build \
  -project "$SCRIPT_DIR/ThreeRT-iOS.xcodeproj" \
  -scheme ThreeRT-iOS \
  -configuration Release \
  -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$SCRIPT_DIR/.build" \
  CODE_SIGN_IDENTITY="" \
  CODE_SIGNING_REQUIRED=NO \
  AD_HOC_CODE_SIGNING_ALLOWED=YES

test -x "$SCRIPT_DIR/.build/Build/Products/Release-iphonesimulator/ThreeRT-iOS.app/ThreeRT-iOS"

if [[ "$RUN_TESTS" -eq 1 ]]; then
  SIM_ID="$(xcrun simctl list devices available iPhone | grep -E 'iPhone [0-9]+' | head -n 1 | sed -E 's/.*\(([0-9A-F-]+)\).*/\1/' || true)"
  if [[ -n "$SIM_ID" ]]; then
    SIM_DEST="platform=iOS Simulator,id=$SIM_ID"
  else
    SIM_DEST="platform=iOS Simulator,name=iPhone 16"
  fi
  echo "==> Running ThreeRTiOSTests on $SIM_DEST..."
  xcodebuild test \
    -project "$SCRIPT_DIR/ThreeRT-iOS.xcodeproj" \
    -scheme ThreeRT-iOS \
    -configuration Release \
    -sdk iphonesimulator \
    -destination "$SIM_DEST" \
    -derivedDataPath "$SCRIPT_DIR/.build" \
    CODE_SIGN_IDENTITY="" \
    CODE_SIGNING_REQUIRED=NO \
    AD_HOC_CODE_SIGNING_ALLOWED=YES
fi
