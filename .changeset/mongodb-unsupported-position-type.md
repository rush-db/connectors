---
'@rushdb/connectors': patch
---

rushdb-sync: a MongoDB stream whose id or cursor holds a value it cannot page by (a BSON Timestamp, a compound document `_id`) now fails with an error naming the field and its type, before anything is sent. Before, its stream was re-read from the start every cycle, with a warning that wrongly called the checkpoint old.
