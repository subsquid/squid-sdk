# Change Log - @subsquid/util-internal-fs

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.3.0
Fri, 11 Dec 2026 16:52:57 GMT

### Minor changes

- New `createS3Client`: an `S3Client` whose every network wait is bounded (connect 10 s; a connection silent for 120 s, waiting for headers, mid-body or pooled, is destroyed), so a lost response becomes a retryable error instead of a request that never settles. A slow but steady transfer is never cut off. `createFs` uses it for `s3://` urls

## 0.2.2
Tue, 10 Nov 2026 07:49:45 GMT

### Patches

- Propagate requestPayer to child filesystems created by S3Fs.cd() and to the list/delete requests in S3Fs.delete(); update dependency ranges: @aws-sdk/client-s3 ^3.1136.0

## 0.2.1
Mon, 14 Sep 2026 10:49:58 GMT

### Patches

- `LocalFs.readStream()` rejects on a missing file

## 0.2.0
Thu, 25 Jul 2024 11:48:18 GMT

### Minor changes

- add metrics for S3 file system handler

## 0.1.2
Fri, 01 Dec 2023 16:55:51 GMT

### Patches

- update dependencies

## 0.1.1
Thu, 28 Sep 2023 20:58:19 GMT

### Patches

- update dependencies
- compile with TypeScript 5

## 0.1.0
Tue, 12 Sep 2023 08:42:04 GMT

### Minor changes

- add `.readFile()` method

## 0.0.0
Wed, 19 Jul 2023 16:48:14 GMT

_Initial release_

