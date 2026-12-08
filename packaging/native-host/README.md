# Linux desktop capture

Build the native receiver with `cargo build --locked --release -p openpaper-capture-host`.
Register the installed extension's ID and the existing local library in the user's
Chrome or Firefox native-messaging directory.

```sh
python3 packaging/native-host/linux.py install --browser firefox \
  --extension "$EXTENSION_ID" --library "$LIBRARY_ID" --store "$STORE_DIRECTORY" \
  --binary target/release/openpaper-capture-host
```

Use `chrome` for Chrome. Pass an absolute directory containing the initialized Openpaper database. Registration binds
to its Linux device and inode and to a 128-bit identity stored in SQLite.
The Linux host keeps a directory descriptor open and uses procfs to stage, verify
and publish files inside that directory throughout the connection. A moved
database aborts publication. New and upgraded P07 stores assign this identity once. Registration can enroll
an older initialized store under the same SQLite write lock. The installer
uses the bundled P07 identity migration when enrolling an older store. Uninstall
a registration created before logical store IDs and enroll the intended store again. If the database is moved or restored as a new file,
remove the old registration and register the intended restored database. The installer checks
the registration before replacing the executable. Run `uninstall` with the same
browser, extension, library and store to remove the binding and retain the library.

Connect to `org.openpaper.capture` and send a V1 capture frame per native message.
One port owns one incomplete transfer. Begin freezes the exact encoded JSON
bytes, and Chunk transfers up to 65,536 raw bytes. Commit returns the V1
`payload.Receipt` with the capture ID, local destination, item ID and original
Begin digest. Preserve the original outbox entry until the receipt is verified
and persisted. After a disconnect, send Status on a fresh port. An unknown
capture needs its original Begin and chunks replayed.

Other replies have `version` set to `v1` and `status` set to `pending`,
`unknown`, `wrong-destination`, `changed-payload`, `invalid-request` or
`store-error`. Corrupt or incomplete framing closes the port.

A port that observes a conflicting committed Begin keeps rejecting that capture ID.
After 64 distinct committed-ID conflicts, reconnect before sending further captures.
