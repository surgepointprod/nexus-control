# CI-only artifacts

`stub-BMDSDIControl/` is a **no-op** stand-in so parsers and sketch structure can compile in CI without the Blackmagic library.

- Firmware `#error`s if this stub is linked **unless** `-DBMD_TSL_ALLOW_STUB_BUILD` is passed.
- **Never** upload a stub build to hardware.
- User-facing zip/tar **excludes** this directory.
