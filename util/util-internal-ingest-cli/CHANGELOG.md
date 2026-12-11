# Change Log - @subsquid/util-internal-ingest-cli

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.2.3
Fri, 11 Dec 2026 16:52:57 GMT

### Patches

- The data service stops a request when its client goes away: `getBlocks` gets an `AbortSignal` aborted on the response close, the handler returns at once and closes the source, instead of waiting for the source's next batch. The default `getBlocks` passes the signal to the archive read

## 0.2.2
Fri, 04 Dec 2026 12:09:43 GMT

### Patches

- the Prometheus registry is exposed to subclasses for their own metrics

## 0.2.1
Mon, 11 May 2026 05:34:26 GMT

_Version update only_

## 0.2.0
Mon, 09 Jun 2025 12:15:37 GMT

### Minor changes

- Add prometheus metrics integration for block ingestion monitoring and processing statistics

## 0.1.1
Mon, 07 Oct 2024 08:48:33 GMT

_Version update only_

## 0.1.0
Thu, 25 Jul 2024 11:48:18 GMT

### Minor changes

- add prometheus metrics

## 0.0.3
Wed, 15 May 2024 10:11:41 GMT

_Version update only_

## 0.0.2
Wed, 17 Apr 2024 12:46:35 GMT

_Version update only_

## 0.0.1
Sun, 17 Mar 2024 23:20:20 GMT

_Initial release_

