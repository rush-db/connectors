---
'@rushdb/connectors': patch
---

rushdb-sync: MongoDB streams now read past their first page. A page position is stored as JSON, so an ObjectId, UUID, Long or Decimal128 `_id` and a date cursor were compared as strings in the next page's filter, and MongoDB never matches a string against those types. A collection with such ids and no cursor stopped after its first page, and a stream with a date cursor found no rows after its first checkpoint. Positions now record the type of each value (`idType`, `cursorType`) and the MongoDB driver restores it.

A MongoDB checkpoint saved by an earlier release has no types: the stream is read from the start once (records are upserted by their ids, so nothing is duplicated), with a warning in the log, and continues from typed checkpoints after that.
