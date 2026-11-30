#!/bin/bash
# 给模拟器(x86_64)打 debug 包:编 Rust 库 → 放进 jniLibs → gradle 打包 → 核对包里的库就是刚编的那个。
# bash scripts/app-test/emu-build.sh
# 要 Android NDK(默认按这台机器的位置找,别处用 ANDROID_NDK_HOME 指)和 rustup target x86_64-linux-android。
set -e
cd "$(dirname "$0")/../.."
NDK="${ANDROID_NDK_HOME:-/d/Android/sdk/ndk/27.0.12077973}"
NDKBIN="$NDK/toolchains/llvm/prebuilt/windows-x86_64/bin"
export PATH="$NDKBIN:$PATH"
export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$(cygpath -w "$NDKBIN/x86_64-linux-android24-clang.cmd")"
export CC_x86_64_linux_android="$(cygpath -w "$NDKBIN/x86_64-linux-android24-clang.cmd")"
export AR_x86_64_linux_android="$(cygpath -w "$NDKBIN/llvm-ar.exe")"
# custom-protocol 必须带:不带的话 debug 包里没有内嵌的界面
cargo build --target x86_64-linux-android -p dsh-tether-app --features tauri/custom-protocol 2>&1 | tail -2
SO=target/x86_64-linux-android/debug/libdsh_tether_app_lib.so
JNI=app/src-tauri/gen/android/app/src/main/jniLibs/x86_64
mkdir -p $JNI
# 每次都重新拷:Git Bash 里 ln -s 出来的可能是一份拷贝而不是链接,那样包里会一直是头一回那份
cp -f $SO $JNI/libdsh_tether_app_lib.so
# 跳过 rustBuild 那个任务:它要调 pnpm(本仓库用 npm),库上面已经编好了
(cd app/src-tauri/gen/android && ./gradlew assembleX86_64Debug -x rustBuildX86_64Debug --offline -q 2>&1 | tail -6)
APK=app/src-tauri/gen/android/app/build/outputs/apk/x86_64/debug/app-x86_64-debug.apk
want=$(stat -c %s $SO); got=$(unzip -l $APK | grep "lib/x86_64/libdsh_tether_app_lib.so" | awk '{print $1}')
if [ "$want" != "$got" ]; then echo "APK carries a different library: $got vs $want"; exit 1; fi
echo "APK ok: $(ls -la --time-style=+%H:%M:%S $APK | awk '{print $5, $6}')"
