# Change Log - @subsquid/raw-archive-recompress

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.2.1
Fri, 11 Dec 2026 16:52:57 GMT

### Patches

- S3 reads use `createS3Client` from `@subsquid/util-internal-fs` with the same bounds as before (connect 10 s, 60 s of silence); the direct `@smithy/node-http-handler` 2.x dependency is dropped

## 0.2.0
Tue, 10 Nov 2026 07:49:45 GMT

### Minor changes

- convert `--to` and `--concurrency`; `status --from/--to` reports one range; S3 requests time out instead of hanging

## 0.1.0
Mon, 14 Sep 2026 10:49:58 GMT

### Minor changes

- tool converting gzip data chunks of a raw archive to zstd

