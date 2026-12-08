# Adapter coverage by execution target

Each fixture omits one test for a production branch. The remaining test
passes and the coverage gate exits 1. Restoring the test produces exit 0.
Each measured axis has a 95% floor.

| Target | Missed arm | Restored |
| --- | --- | --- |
| Rust wasm32, headless Chrome 158 | 4/5 lines, 4/5 regions, 1/2 branches, 1/1 functions | 5/5, 5/5, 2/2, 1/1 |
| Rust wasm32, Node 26.8.2 | 4/5 lines, 4/5 regions, 1/2 branches, 1/1 functions | 5/5, 5/5, 2/2, 1/1 |
| Swift 6.4.2, iOS 27.2 ARM64 simulator | 5/7 lines, 3/4 regions, 1/1 functions | 7/7, 4/4, 1/1 |
| Kotlin 2.3.0, Android API 35 ARM64 emulator | 4/5 lines, 1/2 branches, 17/18 instructions, 1/1 methods, 1/1 classes | 5/5, 2/2, 18/18, 1/1, 1/1 |
| Kotlin 2.3.0, OpenJDK 21 | 3/4 lines, 1/2 branches, 5/6 instructions, 1/1 methods, 1/1 classes | 4/4, 2/2, 6/6, 1/1, 1/1 |
| Kotlin Android, JaCoCo 0.8.16, AGP 9.5.3 installed test APK | 4/5 lines, 1/2 branches, 17/18 instructions, 1/1 methods, 1/1 classes | 5/5, 2/2, 18/18, 1/1, 1/1 |
| Kotlin Android, Kover 0.9.11, AGP 9.5.3 installed test APK | 4/5 lines, 1/2 branches, 16/17 instructions, 1/1 methods, 1/1 classes | 5/5, 2/2, 17/17, 1/1, 1/1 |

Stable Rust 1.98 keeps its host coverage gate. The Wasm gate reads LLVM
counters produced by nightly-2026-06-01 on wasm32-unknown-unknown. Each
feature combination requires its own run. The browser fixture exercises
Rust control flow. Future DOM-dependent code needs browser tests.

The Swift gate reads the linked production object and simulator execution
profile. Xcode's summary returned zero executable lines for the package
library. The raw LLVM data measured regions for both arms. Swift emitted
zero explicit branch counters. Android instrumentation executed an
android.os.Bundle bridge. JVM instrumentation measured a separate helper.

For unmodified generated scaffold, record the generator version and
regeneration command. Authored interfaces, handwritten glue and changes to
generated source enter the relevant production coverage denominator.
These measurements qualify the fixtures. Product coverage follows when the
corresponding authored adapters enter the application.
