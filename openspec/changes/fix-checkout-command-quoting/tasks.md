## 1. Fix

- [x] 1.1 `shellSafeUrl()` and `checkoutCommand()` quoting
- [x] 1.2 Worker: refusal as a message on checkout, `#` comment on create

## 2. Tests

- [x] 2.1 Encoded URL, refused folders, `%20` URLs and Windows folders still work
- [x] 2.2 The produced line run by a real `sh` prints the arguments verbatim and runs nothing
