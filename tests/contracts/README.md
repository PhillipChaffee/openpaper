# Scalar range fixtures

These original synthetic records contain two little-endian unsigned 64-bit
Unicode scalar offsets. The interval includes the start and excludes the end.
The forward record spans offsets 2 through 5. The reversed record swaps them.
The core accepts the former and rejects the latter. The channel preserves both
records so validation runs at the same Rust boundary on each platform.
